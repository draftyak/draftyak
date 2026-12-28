//! Pairs this computer with the hub it starts. No code is shown for that: the hub opens its first
//! pairing window from the secret in the start frame, and this app claims it over the pinned
//! loopback connection. The hub then knows this device and grants it nothing until the owner has
//! set the PIN.

use std::{
    net::{Ipv4Addr, SocketAddr},
    pin::Pin,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use draftyak_transport::{
    CodecError, Error as PairingError, RefusalCode,
    device_request::{DeviceRequest, DeviceStatus, ExchangeError},
    key_store::{HubPairing, StoreError, StoredIdentity},
    pairing::PairingAttempt,
    payload::Payload,
    sidecar::{SidecarError, derive_window_secrets},
};
use tokio::sync::Mutex as Turns;

use crate::{
    hub_child::wire::HubEndpoint,
    master_key::LaunchSecret,
    transport_adapter::{HubClient, HubError},
    trust::{HubStanding, HubTrust, NEEDS_NEXT_LAUNCH, TrustError},
};

/// How the hub's other devices see this one.
const DEVICE_NAME: &str = if cfg!(windows) {
    "Windows computer"
} else if cfg!(target_os = "macos") {
    "Mac"
} else {
    "Linux computer"
};

/// What the host of the hub runs once a hub reports where it listens and before anything else uses
/// it. An error is a fixed code.
pub type OnReady = Box<
    dyn Fn(
            HubEndpoint,
            Arc<HubClient>,
        ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send>>
        + Send
        + Sync,
>;

/// The hub opens its window shortly before it is ready and closes it five minutes later. Until this
/// long after the hub was ready, a closed window has another reason.
const OPEN_AT_LEAST: Duration = Duration::from_secs(240);

/// What became of the claims made with one secret.
#[derive(Default)]
struct Claims {
    /// The app has the hub's answer to one.
    accepted: bool,
    /// This hub never answered one. It may have accepted it.
    unanswered: Option<HubEndpoint>,
}

/// Pairs an unpaired profile with the hub that got `secret`, and compares the hub of a paired one.
/// Made once for each secret, because a secret counts as one pairing code: once the app has the
/// hub's answer to a claim, no other claim is made with it.
///
/// A hub with an owner takes no claim, not even from its own computer. It runs on for its other
/// devices then, and this computer stays unpaired.
pub fn on_ready(secret: LaunchSecret) -> OnReady {
    let claims = Arc::new(Turns::new(Claims::default()));
    Box::new(move |hub, client| {
        let (secret, claims, since) = (secret.clone(), claims.clone(), SystemTime::now());
        Box::pin(async move {
            // A hub that restarts at once must not get a second claim beside the first.
            let mut claims = claims.lock().await;
            pair(client.trust(), &secret, &mut claims, hub, since).await
        })
    })
}

/// `since` is the time at which the hub was ready.
async fn pair(
    trust: &HubTrust,
    secret: &LaunchSecret,
    claims: &mut Claims,
    hub: HubEndpoint,
    since: SystemTime,
) -> Result<(), &'static str> {
    if matches!(trust.standing(), HubStanding::Unavailable(_)) {
        // The hub's own key was read just now, so the credential store may be open again.
        trust.reload().await.map_err(TrustError::code)?;
    }
    match trust.admit() {
        Ok(paired) if paired.hub().identity().hub_pin() == hub.hid => return Ok(()),
        Ok(_) => return Err(HubError::WrongHub.code()),
        Err(TrustError::NotPaired) => {}
        Err(error) => return Err(error.code()),
    }
    // After a crash the hub may know this device although the pairing was never stored here.
    // Another claim would leave a second device there.
    let unfinished = trust.unfinished_pairing(hub.hid).await;
    if let Some(keys) = unfinished.map_err(TrustError::code)?
        && let Some(pairing) = known_device(&keys, hub.port).await?
    {
        let stored = trust.complete_pairing(keys, pairing).await;
        return stored.map_err(TrustError::code);
    }
    if claims.accepted {
        return Err(NEEDS_NEXT_LAUNCH);
    }
    // Stored before the claim, so that a crash from here on leaves the keys to ask with.
    let keys = trust.begin_pairing(hub.hid).await;
    let keys = keys.map_err(TrustError::code)?;
    let Some(pairing) = claim(&keys, secret, claims, hub).await? else {
        let ran_out = since.elapsed().is_ok_and(|waited| waited >= OPEN_AT_LEAST);
        if ran_out || claims.unanswered == Some(hub) {
            // The next start of the hub opens another window.
            return Err(RefusalCode::WindowClosed.code());
        }
        // Only an owner keeps it closed. An error would stop the hub for the owner's other devices.
        return Ok(());
    };
    let stored = trust.complete_pairing(keys, pairing).await;
    stored.map_err(TrustError::code)
}

/// What the hub knows about the device with these keys, or `None` if it knows no such device.
async fn known_device(
    keys: &StoredIdentity,
    port: u16,
) -> Result<Option<HubPairing>, &'static str> {
    let request = DeviceRequest::new("status", None, None).map_err(ExchangeError::code)?;
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let connection = keys.connect(address).await.map_err(pairing_code)?;
    let answer = match request.send(connection).await {
        Ok(answer) => answer,
        Err(ExchangeError::Refused(refusal)) if refusal.code() == "FORBIDDEN" => return Ok(None),
        Err(error) => return Err(error.code()),
    };
    let status = DeviceStatus::read(&answer).ok_or(ExchangeError::InvalidAnswer.code())?;
    let pairing = HubPairing::new(&status.device_id, status.epoch, &[]);
    pairing.map(Some).map_err(StoreError::code)
}

/// `None` if the hub has no window open for this computer.
async fn claim(
    keys: &StoredIdentity,
    secret: &LaunchSecret,
    claims: &mut Claims,
    hub: HubEndpoint,
) -> Result<Option<HubPairing>, &'static str> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = now.map_or(0, |since| since.as_millis() as u64);
    let window = derive_window_secrets(secret.bytes()).map_err(SidecarError::code)?;
    let payload = Payload::for_sidecar(&hub.hid, hub.port, &window, now);
    let payload = payload.map_err(CodecError::code)?;
    drop(window);
    let attempt = PairingAttempt::connect(keys, &payload, 0, DEVICE_NAME, now).await;
    drop(payload);
    let claimed = match attempt.map_err(pairing_code)?.claim().await {
        Ok(claimed) => claimed,
        Err(PairingError::Refused(RefusalCode::WindowClosed)) => return Ok(None),
        Err(error) => {
            if !matches!(error, PairingError::Refused(_)) {
                claims.unanswered = Some(hub);
            }
            return Err(pairing_code(error));
        }
    };
    claims.accepted = true;
    match claimed.reveal().await {
        Ok(device) => {
            let pairing = HubPairing::new(device.device_id(), device.epoch(), &[]);
            pairing.map(Some).map_err(StoreError::code)
        }
        // The hub may have recorded this device although its answer got lost.
        Err(error) => match known_device(keys, hub.port).await {
            Ok(Some(pairing)) => Ok(Some(pairing)),
            _ => Err(pairing_code(error)),
        },
    }
}

fn pairing_code(error: PairingError) -> &'static str {
    match error {
        // The only input that can go out of date here is the window.
        PairingError::InvalidInput => CodecError::Expired.code(),
        PairingError::InvalidKey => StoreError::InvalidKey.code(),
        PairingError::ConnectionFailed => HubError::Unreachable.code(),
        PairingError::TimedOut => ExchangeError::TimedOut.code(),
        PairingError::InvalidResponse => ExchangeError::InvalidAnswer.code(),
        PairingError::Refused(refusal) => refusal.code(),
    }
}

/// The start material and the pairing step for the hub of the profile that `app` holds. Made once
/// for each launch.
#[cfg(feature = "desktop")]
pub fn for_app<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    profile: &crate::profile::ProfileChoice,
    recovery: crate::master_key::RecoveryForStart,
) -> Result<(crate::master_key::HubStartMaterial, OnReady), &'static str> {
    use draftyak_transport::key_store::NativeHubMasterKeyStore;

    let secret = LaunchSecret::random().map_err(SidecarError::code)?;
    let scope = profile.store_scope().map_err(StoreError::code)?;
    let app = app.clone();
    let material = crate::master_key::HubStartMaterial::new(
        move || crate::native_profile::desktop::data_directory(&app),
        move || NativeHubMasterKeyStore::open_profile(&scope),
        recovery,
        secret.clone(),
    );
    Ok((material, on_ready(secret)))
}

#[cfg(test)]
pub(crate) mod tests;
