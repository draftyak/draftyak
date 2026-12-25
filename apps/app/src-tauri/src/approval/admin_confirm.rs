//! Makes a pending operation at the paired hub, and confirms it once the owner has read it: the
//! hub's record is read once more, its challenge has to name exactly what was shown, and the signed
//! statement goes out once, together with the PIN.

use std::{future::Future, pin::Pin};

use draftyak_protocol::{
    device_api, jcs,
    sign::{base64url_decode, base64url_encode},
    statements::common::TTL_MS,
};
use draftyak_transport::{
    device_request::{DeviceRequest, DeviceStatus},
    statements::{PreparedStatement, RetainedStatement, SignedStatement},
};
use serde_json::json;
use zeroize::Zeroizing;

use super::{
    operation::{Asked, Kind, Operation, Refusal},
    secret::{self, Secret},
};
use crate::{
    transport_adapter::{HubClient, HubError},
    trust::TrustError,
};

/// Why the hub didn't answer as asked.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    /// The hub may have acted all the same.
    pub may_have_applied: bool,
}

impl Failure {
    pub const fn refused(code: &'static str) -> Self {
        Self {
            code,
            may_have_applied: false,
        }
    }
}

impl From<HubError> for Failure {
    fn from(error: HubError) -> Self {
        Self {
            code: error.code(),
            may_have_applied: error.may_have_applied(),
        }
    }
}

impl From<TrustError> for Failure {
    fn from(error: TrustError) -> Self {
        HubError::Trust(error).into()
    }
}

impl From<Refusal> for Failure {
    fn from(refusal: Refusal) -> Self {
        Self::refused(refusal.code())
    }
}

/// What every statement of this device has to name.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Names {
    /// The paired hub's pin in hex.
    pub hub: String,
    pub device: String,
}

pub type Answer<'a, T> = Pin<Box<dyn Future<Output = Result<T, Failure>> + Send + 'a>>;

/// All that a confirmation needs from the paired hub and from this device's keys.
pub trait Approver: Send + Sync + 'static {
    fn names(&self) -> Result<Names, Failure>;
    fn device_status(&self) -> Answer<'_, DeviceStatus>;
    /// Sends one request of the device contract once, and returns its checked answer.
    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<&'a [u8]>,
    ) -> Answer<'a, Zeroizing<Vec<u8>>>;
    fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, Failure>;
}

impl Approver for HubClient {
    fn names(&self) -> Result<Names, Failure> {
        let admission = self.trust().admit()?;
        let hub = admission.hub();
        let pin = hub.identity().hub_pin();
        Ok(Names {
            hub: pin.iter().map(|byte| format!("{byte:02x}")).collect(),
            device: hub.pairing().device_id().to_owned(),
        })
    }

    fn device_status(&self) -> Answer<'_, DeviceStatus> {
        Box::pin(async { Ok(self.status().await?) })
    }

    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<&'a [u8]>,
    ) -> Answer<'a, Zeroizing<Vec<u8>>> {
        Box::pin(async move {
            let request = DeviceRequest::new(route, id, body).map_err(HubError::Exchange)?;
            let answer = self.request(&request).await?;
            Ok(Zeroizing::new(answer.body().to_vec()))
        })
    }

    fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, Failure> {
        Ok(self.trust().sign(statement)?)
    }
}

/// What a confirmation that didn't succeed leaves behind.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Halt {
    /// Nothing happened, and the operation still stands.
    Standing(&'static str),
    /// The operation is over, and this confirmation did nothing.
    Over(&'static str),
    /// The hub may have acted, and it can't say any more.
    Unknown(&'static str),
}

/// A failure after which the owner may try the same operation again.
pub fn passing(code: &str) -> bool {
    matches!(
        code,
        "CHALLENGE_INVALID"
            | "HUB_ADDRESS_UNKNOWN"
            | "HUB_ANSWER_INVALID"
            | "HUB_NOT_READY"
            | "HUB_TIMED_OUT"
            | "HUB_UNANSWERED"
            | "HUB_UNREACHABLE"
            | "PIN_FORMAT"
            | "PIN_INVALID"
            | "PIN_LOCKED"
            | "UNAVAILABLE"
    )
}

fn halt(failure: Failure) -> Halt {
    if passing(failure.code) {
        Halt::Standing(failure.code)
    } else {
        Halt::Over(failure.code)
    }
}

/// Makes the operation, and returns the hub's record of it once it is what was asked for.
pub async fn propose(hub: &dyn Approver, asked: &Asked) -> Result<Operation, Failure> {
    if asked.lacks_value() {
        return Err(Refusal::Request.into());
    }
    let status = hub.device_status().await?;
    asked.check_device(status.confirmed, &status.capabilities)?;
    let body = asked.request().to_string();
    let created = hub
        .ask("new-operation", None, Some(body.as_bytes()))
        .await?;
    let created = jcs::parse_strict(&created).map_err(|_| Refusal::Invalid)?;
    let id = created["id"].as_str().ok_or(Refusal::Invalid)?;
    let operation = review(hub, asked, id).await?;
    operation.check_grant(&hub.names()?.device, &status.capabilities)?;
    Ok(operation)
}

async fn review(hub: &dyn Approver, asked: &Asked, id: &str) -> Result<Operation, Failure> {
    let received = hub.ask("operation-review", Some(id), None).await?;
    Ok(Operation::read(asked, id, &received)?)
}

/// Gives the hub the secret that `shown` takes, once and before the confirmation. Without an answer
/// nobody can know whether the hub holds it, so only a new operation takes another.
pub async fn hand_over(
    hub: &dyn Approver,
    asked: &Asked,
    shown: &Operation,
    secret: &Secret,
) -> Result<(), Halt> {
    const UNKNOWN: Halt = Halt::Over("SECRET_UNANSWERED");
    if !shown.kind().takes_secret() {
        return Err(Halt::Over(Refusal::Kind.code()));
    }
    let current = review(hub, asked, shown.id()).await.map_err(halt)?;
    if !shown.is(&current) {
        return Err(Halt::Over("OPERATION_CHANGED"));
    }
    let body = secret::object(&[("secret", secret.reveal())]);
    match hub
        .ask("operation-secret", Some(shown.id()), Some(&body))
        .await
    {
        Ok(answer) => match jcs::parse_strict(&answer) {
            Ok(held) if held["id"] == shown.id() => Ok(()),
            _ => Err(UNKNOWN),
        },
        Err(failure) if failure.may_have_applied => Err(UNKNOWN),
        Err(failure) if ["INVALID_REQUEST", "TOO_LARGE"].contains(&failure.code) => {
            Err(Halt::Standing("SECRET_REFUSED"))
        }
        Err(failure) => Err(halt(failure)),
    }
}

/// Confirms `shown`, which the owner has read, with the PIN.
pub async fn confirm(
    hub: &dyn Approver,
    asked: &Asked,
    shown: &Operation,
    pin: &str,
) -> Result<(), Halt> {
    let kind = shown.kind();
    if !kind.confirmable() {
        return Err(Halt::Over(Refusal::Kind.code()));
    }
    if !pin_fits(pin) {
        return Err(Halt::Standing("PIN_FORMAT"));
    }
    let current = review(hub, asked, shown.id()).await.map_err(halt)?;
    if !shown.is(&current) {
        return Err(Halt::Over("OPERATION_CHANGED"));
    }
    let statement = challenge(hub, shown).await.map_err(halt)?;
    let signed = hub.sign(&statement).map_err(halt)?;
    let approval = envelope(&signed, pin);
    match hub.ask(kind.route(), None, Some(&approval)).await {
        Ok(answer) if accepts(&answer, kind, shown.id()) => Ok(()),
        Ok(_) => Err(Halt::Unknown("HUB_ANSWER_INVALID")),
        Err(failure) if failure.may_have_applied => {
            Err(read_back(hub, asked, shown, failure.code).await)
        }
        Err(failure) => Err(halt(failure)),
    }
}

/// The hub's own rule for a PIN, checked before anything is asked with it.
pub fn pin_fits(pin: &str) -> bool {
    (6..=64).contains(&pin.len()) && pin.bytes().all(|byte| byte.is_ascii_digit())
}

/// The hub's statement, taken only when it names the shown operation, this hub and this device.
/// Its epoch is checked where it is signed.
async fn challenge(hub: &dyn Approver, shown: &Operation) -> Result<PreparedStatement, Failure> {
    const MISMATCH: Failure = Failure::refused("CHALLENGE_MISMATCH");
    let typ = shown.kind().statement();
    let wanted = json!({"kind": typ, "id": shown.id()});
    let names = hub.names()?;
    let answer = hub
        .ask("challenge", None, Some(wanted.to_string().as_bytes()))
        .await?;
    let challenge = jcs::parse_strict(&answer).map_err(|_| MISMATCH)?;
    let context = json!({"hub": names.hub, "device": names.device});
    if !device_api::check_challenge(&challenge, shown.review(), &wanted, &context) {
        return Err(MISMATCH);
    }
    let bytes = challenge["statement"]
        .as_str()
        .and_then(base64url_decode)
        .ok_or(MISMATCH)?;
    let statement = PreparedStatement::from_received(typ, &bytes)
        .map_err(|error| Failure::refused(error.code()))?;
    let issued = match statement.statement() {
        RetainedStatement::Admin(statement) => statement.iat,
        RetainedStatement::PairConfirm(statement) => statement.iat,
        RetainedStatement::Send(_) => return Err(MISMATCH),
    };
    // Both times are the hub's own, so it doesn't matter what this computer's clock says.
    let ends = shown.expires_at();
    if issued > ends || ends - issued > TTL_MS {
        return Err(MISMATCH);
    }
    Ok(statement)
}

fn envelope(signed: &SignedStatement, pin: &str) -> Zeroizing<Vec<u8>> {
    secret::object(&[
        ("pin", pin),
        ("signature", &base64url_encode(signed.signature())),
        ("statement", &base64url_encode(signed.bytes())),
    ])
}

fn accepts(answer: &[u8], kind: Kind, id: &str) -> bool {
    jcs::parse_strict(answer)
        .is_ok_and(|accepted| accepted["kind"] == kind.statement() && accepted["id"] == id)
}

/// After a lost answer. The hub uses an operation once, so one that still stands did nothing.
async fn read_back(
    hub: &dyn Approver,
    asked: &Asked,
    shown: &Operation,
    code: &'static str,
) -> Halt {
    match review(hub, asked, shown.id()).await {
        Ok(current) if shown.is(&current) => Halt::Standing(code),
        _ => Halt::Unknown(code),
    }
}

/// A fixed code in words for the owner.
pub fn explain(code: &'static str) -> String {
    match code {
        "PIN_FORMAT" => "A PIN has 6 to 64 digits.",
        "PIN_INVALID" => "That PIN isn't right.",
        "PIN_LOCKED" => "The PIN is locked after too many wrong tries. Try again later.",
        "CHALLENGE_INVALID" => "The hub took too long to check this. Type the PIN again.",
        "NOT_FOUND" | "STALE" => {
            "The hub no longer has this request. It ended, it was used, the hub restarted, or \
             something that it names has changed."
        }
        "CHALLENGE_MISMATCH"
        | "OPERATION_CHANGED"
        | "OPERATION_DIGEST_MISMATCH"
        | "OPERATION_MISMATCH"
        | "OPERATION_REVIEW_INVALID" => {
            "The hub answered with something else than what was asked for. Nothing was confirmed."
        }
        "OPERATION_NOT_SHOWN" => {
            "This app can't show all of this request, so nothing was confirmed. Update DraftYak on \
             this computer and try again."
        }
        "DEVICE_CAPABILITY_MISSING" | "DEVICE_NOT_CONFIRMED" | "FORBIDDEN" => {
            "This device may not do this on this hub."
        }
        "POLICY_DENIED" => "A rule of the hub doesn't allow this.",
        "SIGNATURE_INVALID" => "The hub didn't accept this device's signature.",
        "INVALID_REQUEST" => "This hub can't do this yet.",
        "SECRET_REFUSED" => "The hub didn't take what was entered, and nothing was changed.",
        "SECRET_UNANSWERED" => {
            "It isn't known whether the hub got what was entered, and it isn't sent again. Nothing \
             was confirmed or changed. Start again to enter it for a new request."
        }
        "WINDOW_UNAVAILABLE" => "None of the hub's addresses can be reached by another device.",
        "PAIR_CODE_OTHER_HUB" => {
            "The hub answered with a code for another hub, so it isn't shown here. Try again."
        }
        "PAIR_DIGITS_DIFFERED" => {
            "You said that this device shows other digits. Pair it again with a new code."
        }
        "HUB_IDENTITY_MISMATCH" => {
            "Something else answered at the hub's address. Nothing was sent to it."
        }
        "HUB_FORGET_UNFINISHED" | "HUB_NOT_PAIRED" | "HUB_TRUST_CHANGED" => {
            "This computer isn't connected to that hub any more."
        }
        "HUB_ADDRESS_UNKNOWN"
        | "HUB_ANSWER_INVALID"
        | "HUB_NOT_READY"
        | "HUB_TIMED_OUT"
        | "HUB_UNANSWERED"
        | "HUB_UNREACHABLE"
        | "UNAVAILABLE" => "The hub didn't answer.",
        _ => return format!("This couldn't be done ({code})."),
    }
    .to_owned()
}

#[cfg(test)]
pub(crate) mod tests;
