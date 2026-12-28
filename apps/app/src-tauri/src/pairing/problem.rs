//! Why a pairing can't begin, or how it ended: a fixed code, and plain words for the window.

use draftyak_transport::{
    CodecError, Error, RefusalCode, device_request::ExchangeError, key_store::StoreError,
    tls::DialError,
};

use crate::trust::TrustError;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Problem {
    /// The clipboard holds something else than a pairing code, or nothing.
    NoCode,
    Clipboard,
    /// The text isn't a pairing code that can be used.
    Code(CodecError),
    CodeUsed,
    /// Another pairing is running here.
    Busy,
    HubHere,
    /// The profile's key store isn't open yet.
    Unavailable,
    Trust(TrustError),
    /// What must not be forgotten can't be written down.
    Record,
    WrongHub,
    NetworkBlocked,
    Unreachable,
    Refused(RefusalCode),
    /// The connection broke off after something was sent.
    Unanswered,
    InvalidAnswer,
    Expired,
    Cancelled,
    /// The owner saw different numbers on the two screens.
    NumbersDiffer,
    /// The hub answered for another device or epoch than the ones it gave this one.
    OtherDevice,
    /// The hub doesn't know this device any more.
    Dismissed,
    /// The key store no longer holds what the waiting device was paired with.
    KeysMissing,
}

impl Problem {
    pub fn code(self) -> &'static str {
        match self {
            Self::NoCode => "PAIR_CLIPBOARD_NO_CODE",
            Self::Clipboard => "PAIR_CLIPBOARD_UNAVAILABLE",
            Self::Code(error) => error.code(),
            Self::CodeUsed => "PAIR_CODE_USED",
            Self::Busy => "PAIR_BUSY",
            Self::HubHere => "PAIR_HUB_MODE",
            Self::Unavailable => "PAIR_UNAVAILABLE",
            Self::Trust(error) => error.code(),
            Self::Record => "PAIR_RECORD_UNAVAILABLE",
            Self::WrongHub => "HUB_IDENTITY_MISMATCH",
            Self::NetworkBlocked => "PAIR_LOCAL_NETWORK_BLOCKED",
            Self::Unreachable => "HUB_UNREACHABLE",
            Self::Refused(refusal) => refusal.code(),
            Self::Unanswered => "HUB_UNANSWERED",
            Self::InvalidAnswer => "HUB_ANSWER_INVALID",
            Self::Expired => "PAIR_EXPIRED",
            Self::Cancelled => "PAIR_CANCELLED",
            Self::NumbersDiffer => "PAIR_NUMBERS_DIFFER",
            Self::OtherDevice => TrustError::OtherDevice.code(),
            Self::Dismissed => "PAIR_DEVICE_DISMISSED",
            Self::KeysMissing => "PAIR_KEYS_MISSING",
        }
    }

    pub fn text(self) -> &'static str {
        match self {
            Self::NoCode => {
                "No DraftYak pairing code was copied. Copy the whole code from the hub's screen \
                 and nothing else, then choose Paste pairing code again."
            }
            Self::Clipboard => {
                "The system keeps DraftYak from what was copied, or another program has it just \
                 now. Copy the code again, then choose Paste pairing code once more."
            }
            Self::Code(CodecError::Prefix) => {
                "This isn't a DraftYak pairing code. Copy the whole code from the hub's screen."
            }
            Self::Code(CodecError::Expired) => {
                "This pairing code has expired. Make a new one on the hub."
            }
            Self::Code(_) => {
                "This pairing code is damaged or incomplete. Copy it from the hub's screen again."
            }
            Self::CodeUsed => {
                "This pairing code was used before, and each one works once. Make a new one on the \
                 hub."
            }
            Self::Busy => {
                "A pairing is running on this computer. Finish or stop it before you use another \
                 code."
            }
            Self::HubHere => {
                "This computer runs a hub of its own, so it can't connect to another one."
            }
            Self::Unavailable => "DraftYak isn't ready yet. Try again in a moment.",
            Self::Trust(TrustError::AlreadyPaired) => {
                "This computer is connected to a hub already. Forget that hub first."
            }
            Self::Trust(TrustError::Forgetting) => {
                "This computer hasn't finished forgetting its last hub. Finish that first."
            }
            Self::Trust(TrustError::Store(StoreError::Corrupt | StoreError::InvalidKey)) => {
                "The keys that this computer keeps for its hub are damaged. Forget that hub first."
            }
            Self::Trust(_) => {
                "DraftYak can't use the place where this computer keeps its keys. Unlock it and \
                 try again."
            }
            Self::Record => {
                "DraftYak can't write to its own folder. Check that the disk isn't full, then try \
                 again."
            }
            Self::WrongHub => {
                "Another computer answered. Its key isn't the one in the pairing code, so nothing \
                 was sent to it. Check the hub ID, or make a new code on the hub."
            }
            Self::NetworkBlocked => {
                "macOS may be keeping DraftYak off your local network. Open System Settings, \
                 Privacy & Security, Local Network, and allow DraftYak. Then try again."
            }
            Self::Unreachable => {
                "The hub can't be reached. Check that it is running and that both computers are on \
                 the same network."
            }
            Self::Refused(RefusalCode::WindowClosed) => {
                "The hub has closed this pairing. Its code was used, cancelled or expired. Make a \
                 new one on the hub."
            }
            Self::Refused(RefusalCode::CommitmentMismatch) => {
                "The hub received something else than this computer sent. Another computer may be \
                 in between, so the pairing was ended. Make a new code on the hub."
            }
            Self::Refused(_) => {
                "The hub refused this computer. Make a new code on the hub, and check that both \
                 computers have the same version of DraftYak."
            }
            Self::Unanswered => {
                "The connection to the hub broke off. Make a new code on the hub and try again."
            }
            Self::InvalidAnswer => {
                "The hub's answer makes no sense to this computer. Check that both have the same \
                 version of DraftYak."
            }
            Self::Expired => "The time for this pairing is over. Make a new code on the hub.",
            Self::Cancelled => "The pairing was stopped. This computer isn't connected to the hub.",
            Self::NumbersDiffer => {
                "Don't go on. Different numbers mean that another computer may be in between. \
                 Refuse this computer on the hub too, and don't use the code again."
            }
            Self::OtherDevice => {
                "The hub took this computer for another one, so the pairing was ended. Make a new \
                 code on the hub."
            }
            Self::Dismissed => {
                "The hub refused this computer or no longer knows it. Make a new code on the hub \
                 to try again."
            }
            Self::KeysMissing => {
                "This computer no longer has the keys that it showed the hub. Make a new code on \
                 the hub."
            }
        }
    }

    /// Whether trying again leads to the same answer until something else has changed first.
    pub(super) fn is_settled(self) -> bool {
        matches!(
            self,
            Self::HubHere
                | Self::Trust(
                    TrustError::AlreadyPaired
                        | TrustError::Forgetting
                        | TrustError::Store(StoreError::Corrupt | StoreError::InvalidKey)
                )
        )
    }

    /// Whether the hub's confirmation can no longer come, or would no longer help.
    pub(super) fn ends_waiting(self) -> bool {
        matches!(
            self,
            Self::OtherDevice
                | Self::Dismissed
                | Self::KeysMissing
                | Self::Trust(TrustError::AlreadyPaired | TrustError::Forgetting)
        )
    }
}

impl From<TrustError> for Problem {
    fn from(error: TrustError) -> Self {
        Self::Trust(error)
    }
}

/// From the claim on, something was sent.
impl From<Error> for Problem {
    fn from(error: Error) -> Self {
        match error {
            Error::Refused(refusal) => Self::Refused(refusal),
            Error::InvalidResponse => Self::InvalidAnswer,
            // The attempt itself refuses to go on once the code's time is over.
            Error::InvalidInput => Self::Expired,
            Error::ConnectionFailed | Error::TimedOut | Error::InvalidKey => Self::Unanswered,
        }
    }
}

impl From<ExchangeError> for Problem {
    fn from(error: ExchangeError) -> Self {
        match error {
            ExchangeError::Refused(refusal) if refusal.code() == "FORBIDDEN" => Self::Dismissed,
            ExchangeError::InvalidAnswer | ExchangeError::InvalidRequest => Self::InvalidAnswer,
            ExchangeError::Refused(_) | ExchangeError::Unanswered | ExchangeError::TimedOut => {
                Self::Unreachable
            }
        }
    }
}

impl Problem {
    /// Why nothing at `address` answered as the hub.
    pub(super) fn dial(address: &str, error: DialError, macos: bool) -> Self {
        match error {
            DialError::WrongHub => Self::WrongHub,
            DialError::NoRoute if macos && is_local(address) => Self::NetworkBlocked,
            _ => Self::Unreachable,
        }
    }

    /// Of several addresses that failed, the reason that tells the owner most.
    pub(super) fn telling(self, other: Self) -> Self {
        let weight = |problem| match problem {
            Self::WrongHub => 2,
            Self::NetworkBlocked => 1,
            _ => 0,
        };
        if weight(other) > weight(self) {
            other
        } else {
            self
        }
    }
}

/// Whether macOS counts the host of a checked address as part of the local network. A name in a
/// home network ends in `.local` or in one of the names kept for that.
fn is_local(address: &str) -> bool {
    use std::net::{IpAddr, Ipv6Addr};

    let host = address.rsplit_once(':').map_or(address, |(host, _)| host);
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse() {
        Ok(IpAddr::V4(ip)) => ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => {
            let first = Ipv6Addr::segments(&ip)[0];
            first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80
        }
        Err(_) => {
            !host.contains('.')
                || [".local", ".lan", ".home.arpa", ".internal"]
                    .iter()
                    .any(|end| host.ends_with(end))
        }
    }
}
