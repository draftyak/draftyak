//! The native work of a pairing, outside every lock: one claim with its reveal, and then the
//! waiting device's questions. Both end with the connector, or when their [`super::Task`] is
//! dropped.

use std::{mem, sync::Weak, time::Duration};

use draftyak_desktop_pairing::{Clock, DeviceRef};
use draftyak_protocol::statements::pair_confirm::{ConfirmationPreset, can_confirm};
use draftyak_transport::{
    device_request::{DeviceRequest, DeviceStatus},
    key_store::{HubPairing, StoredIdentity},
    pairing::PairingAttempt,
    payload::Payload,
    sas::SasPreview,
    tls::PinnedConnection,
};
use tokio::time::{sleep, timeout};

use super::{Follow, Heard, Problem, Shared, Waiting, Window};
use crate::trust::{HubStanding, HubTrust, TrustError};

const ON_MACOS: bool = cfg!(target_os = "macos");
/// Shared equally by the hub's addresses, so that dead ones can't starve a working one.
const CONNECTING: Duration = Duration::from_secs(25);
/// The owner may have to unlock the place where this computer keeps its keys.
const OPENING: Duration = Duration::from_secs(60);
const OPENING_PAUSE: Duration = Duration::from_millis(100);
/// So many questions follow each other quickly, while somebody probably sits at the hub.
const QUICK: u32 = 60;
const LONGEST_PAUSE: Duration = Duration::from_secs(60);

fn share(addresses: &[String]) -> Duration {
    CONNECTING / u32::try_from(addresses.len().max(1)).unwrap_or(u32::MAX)
}

/// Claims once, reveals once and reports the numbers to compare, or why there are none.
pub(super) async fn pair(shared: Weak<Shared>, code: Payload, window: Window) {
    let result = claim(&shared, &code, &window).await;
    let Some(shared) = shared.upgrade() else {
        return;
    };
    match result {
        Ok((pairing, numbers)) => shared.revealed(window, pairing, numbers),
        Err(problem) => shared.failed(&window, problem),
    }
}

async fn claim(
    shared: &Weak<Shared>,
    code: &Payload,
    window: &Window,
) -> Result<(HubPairing, SasPreview), Problem> {
    let trust = opened(shared).await?;
    read_again(&trust).await?;
    let keys = trust.begin_pairing(code.hub_pin()).await?;
    let (attempt, reached) = reach(shared, &keys, code).await?;
    let accepted = attempt.claim().await?;
    let device = DeviceRef::new(accepted.device_id(), accepted.epoch());
    let mut addresses = code.native_addresses().to_vec();
    addresses[..=reached].rotate_right(1);
    let pairing = HubPairing::new(device.id(), device.epoch(), &addresses)
        .map_err(|_| Problem::InvalidAnswer)?;
    let written = {
        let shared = shared.upgrade().ok_or(Problem::Cancelled)?;
        let (number, kept) = shared.claimed(window, device)?;
        let records = shared.records.clone();
        shared
            .runtime
            .spawn_blocking(move || records.write(number, &kept))
    };
    // A code that isn't on record as used must not be revealed.
    if !matches!(written.await, Ok(Ok(()))) {
        return Err(Problem::Record);
    }
    Ok((pairing, accepted.reveal().await?))
}

/// The trust, once the owner's consent has opened this profile's keys.
async fn opened(shared: &Weak<Shared>) -> Result<HubTrust, Problem> {
    let opened = async {
        let mut asked = false;
        loop {
            {
                let shared = shared.upgrade().ok_or(Problem::Cancelled)?;
                if shared.surroundings.runs_a_hub() {
                    return Err(Problem::HubHere);
                }
                if let Some(trust) = shared.surroundings.trust() {
                    return Ok(trust);
                }
                if !mem::replace(&mut asked, true) {
                    shared.surroundings.open();
                } else if shared.surroundings.refusal().is_some() {
                    return Err(shared.locked());
                }
            }
            sleep(OPENING_PAUSE).await;
        }
    };
    timeout(OPENING, opened)
        .await
        .unwrap_or(Err(Problem::Unavailable))
}

/// Reads the keys once more if that failed the last time.
async fn read_again(trust: &HubTrust) -> Result<(), TrustError> {
    match trust.standing() {
        HubStanding::Unavailable(TrustError::Store(_)) => trust.reload().await,
        _ => Ok(()),
    }
}

/// Connects to the first of the code's addresses that holds the hub's key.
async fn reach(
    shared: &Weak<Shared>,
    keys: &StoredIdentity,
    code: &Payload,
) -> Result<(PairingAttempt, usize), Problem> {
    let addresses = code.native_addresses();
    let mut problem = Problem::Unreachable;
    for (at, address) in addresses.iter().enumerate() {
        let (name, now) = {
            let shared = shared.upgrade().ok_or(Problem::Cancelled)?;
            (shared.device_name.clone(), shared.now.now_ms())
        };
        if now > code.expires_at_ms() {
            return Err(Problem::Expired);
        }
        let dialled = PairingAttempt::dial(keys, code, at, &name, now);
        match timeout(share(addresses), dialled).await {
            Ok(Ok(attempt)) => return Ok((attempt, at)),
            Ok(Err(error)) => {
                problem = problem.telling(Problem::dial(address, error, ON_MACOS));
            }
            Err(_) => {}
        }
    }
    Err(problem)
}

/// Asks the hub whether it has confirmed this device, and hands it to the trust once it has.
pub(super) async fn wait(shared: Weak<Shared>, turn: u64, waiting: Waiting) {
    let mut asked = 0;
    loop {
        let Some((trust, wake, pace)) = shared.upgrade().map(|shared| {
            let trust = shared.surroundings.trust().ok_or_else(|| shared.locked());
            // After a restart the owner's consent still holds. Opening the keys can make the system
            // ask for a password, so it is tried once and then again whenever this is woken.
            if asked == 0 && trust.is_err() && !shared.surroundings.runs_a_hub() {
                shared.surroundings.open();
            }
            (trust, shared.ask.clone(), shared.pace)
        }) else {
            return;
        };
        let heard = match &trust {
            Ok(trust) => {
                if asked == 0 {
                    let _ = read_again(trust).await;
                }
                ask(trust, &waiting).await
            }
            Err(problem) => Heard::Failed(*problem),
        };
        let Some(follow) = shared.upgrade().map(|shared| shared.heard(turn, heard)) else {
            return;
        };
        let follow = match (follow, &trust) {
            (Follow::Complete, Ok(trust)) => {
                let stored = complete(trust, &waiting).await;
                match shared.upgrade() {
                    Some(shared) => shared.completed(stored),
                    None => return,
                }
            }
            (follow, _) => follow,
        };
        if follow == Follow::Stop {
            return;
        }
        asked += 1;
        if timeout(pause(pace, asked), wake.notified()).await.is_ok() {
            asked = 0;
        }
    }
}

/// `pace` for the first questions, then twice as long after every ten, up to a minute.
fn pause(pace: Duration, asked: u32) -> Duration {
    let doubled = (asked.saturating_sub(QUICK) / 10).min(16);
    pace.saturating_mul(1 << doubled).min(LONGEST_PAUSE)
}

async fn ask(trust: &HubTrust, waiting: &Waiting) -> Heard {
    match status(trust, waiting).await {
        Ok(status) => judge(&waiting.pairing, &status),
        Err(problem) => Heard::Failed(problem),
    }
}

async fn status(trust: &HubTrust, waiting: &Waiting) -> Result<DeviceStatus, Problem> {
    let keys = trust.unfinished_pairing(waiting.hub_pin).await?;
    let keys = keys.ok_or(Problem::KeysMissing)?;
    let connection = connect(&keys, waiting.pairing.addresses()).await?;
    let request = DeviceRequest::new("status", None, None)?;
    let answer = request.send(connection).await?;
    DeviceStatus::read(&answer).ok_or(Problem::InvalidAnswer)
}

async fn connect(keys: &StoredIdentity, addresses: &[String]) -> Result<PinnedConnection, Problem> {
    let mut problem = Problem::Unreachable;
    for address in addresses {
        match timeout(share(addresses), keys.dial(address)).await {
            Ok(Ok(connection)) => return Ok(connection),
            Ok(Err(error)) => {
                problem = problem.telling(Problem::dial(address, error, ON_MACOS));
            }
            Err(_) => {}
        }
    }
    Err(problem)
}

fn judge(pairing: &HubPairing, status: &DeviceStatus) -> Heard {
    if status.device_id != pairing.device_id() || status.epoch != pairing.epoch() {
        Heard::Failed(Problem::OtherDevice)
    } else if !status.confirmed {
        Heard::NotYet
    } else if can_confirm(&status.capabilities, ConfirmationPreset::Desktop) {
        Heard::Confirmed
    } else {
        Heard::FewerRights
    }
}

async fn complete(trust: &HubTrust, waiting: &Waiting) -> Result<(), Problem> {
    let keys = trust.unfinished_pairing(waiting.hub_pin).await?;
    let keys = keys.ok_or(Problem::KeysMissing)?;
    trust
        .complete_pairing(keys, waiting.pairing.clone())
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_questions_get_rarer_and_never_stop() {
        let pace = Duration::from_secs(2);
        assert_eq!(pause(pace, 1), pace);
        assert_eq!(pause(pace, QUICK + 9), pace);
        assert_eq!(pause(pace, QUICK + 10), 2 * pace);
        assert_eq!(pause(pace, QUICK + 40), 16 * pace);
        for asked in [QUICK + 50, 10_000, u32::MAX] {
            assert_eq!(pause(pace, asked), LONGEST_PAUSE);
        }
    }
}
