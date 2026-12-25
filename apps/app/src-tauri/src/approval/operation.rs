//! A pending operation of the hub that the owner confirms with the PIN. The hub's record is
//! checked here against what was asked for before any of it is shown, and each kind has one fixed
//! layout that leaves nothing of the record out.

use std::{fmt, time::Duration};

use draftyak_protocol::{
    device_api::{self, admin::can_grant, required_capability},
    hash::{jcs_sha256, sha256_hex},
    jcs,
    sign::base64url_decode,
    statements::pair_confirm::{ConfirmationPreset, DeviceCapability, can_confirm},
};
use serde_json::{Value, json};

use super::{
    panel::{Block, Fact, Tone},
    render::{people, text::Text},
    time::Clock,
};

/// The kinds that have a layout. Every other kind is refused before the hub is asked.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    PairConfirm,
    AccountConnect,
    AccountDisconnect,
    AccountModeFull,
    DeviceCapabilities,
    DataBackup,
    PluginInstall,
    PluginUpgrade,
}

impl Kind {
    pub const ALL: [Self; 8] = [
        Self::PairConfirm,
        Self::AccountConnect,
        Self::AccountDisconnect,
        Self::AccountModeFull,
        Self::DeviceCapabilities,
        Self::DataBackup,
        Self::PluginInstall,
        Self::PluginUpgrade,
    ];

    pub fn find(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::PairConfirm => "pair-confirm",
            Self::AccountConnect => "account.connect",
            Self::AccountDisconnect => "account.disconnect",
            Self::AccountModeFull => "account.mode-full",
            Self::DeviceCapabilities => "security.device-capabilities",
            Self::DataBackup => "data.backup",
            Self::PluginInstall => "plugin.install",
            Self::PluginUpgrade => "plugin.upgrade",
        }
    }

    /// The type of the statement that confirms this kind.
    pub fn statement(self) -> &'static str {
        match self {
            Self::PairConfirm => "pair-confirm.v1",
            _ => "admin.v1",
        }
    }

    /// Where the signed statement goes.
    pub fn route(self) -> &'static str {
        match self {
            Self::PairConfirm => "pair-confirmation",
            _ => "admin",
        }
    }

    /// Whether the record says enough to decide on. A plugin's names its hosts and permissions
    /// only by their hashes, which nobody can judge.
    pub fn confirmable(self) -> bool {
        !matches!(self, Self::PluginInstall | Self::PluginUpgrade)
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::PairConfirm => "Confirm a new device",
            Self::AccountConnect => "Connect an account",
            Self::AccountDisconnect => "Disconnect an account",
            Self::AccountModeFull => "Allow sending from an account",
            Self::DeviceCapabilities => "Give a device more rights",
            Self::DataBackup => "Back up this hub",
            Self::PluginInstall => "Install a plugin",
            Self::PluginUpgrade => "Update a plugin",
        }
    }

    pub fn action(self) -> &'static str {
        match self {
            Self::PairConfirm => "Confirm device",
            Self::AccountConnect => "Connect",
            Self::AccountDisconnect => "Disconnect",
            Self::AccountModeFull => "Allow sending",
            Self::DeviceCapabilities => "Give these rights",
            Self::DataBackup => "Back up",
            Self::PluginInstall => "Install",
            Self::PluginUpgrade => "Update",
        }
    }

    pub fn accepted(self) -> &'static str {
        match self {
            Self::PairConfirm => "The device is confirmed and can use this hub now.",
            Self::AccountConnect => "The hub accepted this and connects the account.",
            Self::AccountDisconnect => "The hub accepted this and disconnects the account.",
            Self::AccountModeFull => {
                "Messages can be sent from this account now. Each one still needs your approval."
            }
            Self::DeviceCapabilities => "The device has the rights that were shown.",
            Self::DataBackup => "The hub accepted this and makes the backup.",
            Self::PluginInstall | Self::PluginUpgrade => "The hub accepted this.",
        }
    }
}

/// Why an operation isn't shown or confirmed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// A kind without a layout here.
    Kind,
    /// IDs or a preset that the kind doesn't take.
    Request,
    /// The hub's record isn't one of the device contract.
    Invalid,
    /// The record's digest isn't the one of its subject.
    Digest,
    /// The record is about something else than what was asked for.
    Mismatch,
    /// This device isn't confirmed at the hub.
    Unconfirmed,
    /// This device may not ask for this, or would give away more than it has.
    Capability,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Kind => "OPERATION_KIND_REFUSED",
            Self::Request => "OPERATION_REQUEST_INVALID",
            Self::Invalid => "OPERATION_REVIEW_INVALID",
            Self::Digest => "OPERATION_DIGEST_MISMATCH",
            Self::Mismatch => "OPERATION_MISMATCH",
            Self::Unconfirmed => "DEVICE_NOT_CONFIRMED",
            Self::Capability => "DEVICE_CAPABILITY_MISSING",
        }
    }
}

/// What a caller asks for: a kind, IDs and, for a new device, the rights it gets. Nothing else
/// ever comes from outside native code.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Asked {
    kind: Kind,
    ids: Vec<String>,
    preset: Option<ConfirmationPreset>,
}

impl Asked {
    pub fn new(kind: &str, ids: &[String], preset: Option<&str>) -> Result<Self, Refusal> {
        let asked = Self {
            kind: Kind::find(kind).ok_or(Refusal::Kind)?,
            ids: ids.to_vec(),
            preset: preset
                .map(|preset| serde_json::from_value(json!(preset)))
                .transpose()
                .map_err(|_| Refusal::Request)?,
        };
        if device_api::check_route_request("new-operation", Some(&asked.request())) {
            Ok(asked)
        } else {
            Err(Refusal::Request)
        }
    }

    pub fn kind(&self) -> Kind {
        self.kind
    }

    /// The body of `new-operation`.
    pub fn request(&self) -> Value {
        let mut request = json!({"kind": self.kind.name(), "ids": self.ids});
        if let Some(preset) = self.preset {
            request["preset"] = json!(preset);
        }
        request
    }

    /// What the hub would refuse anyway, found before the owner reads anything.
    pub fn check_device(
        &self,
        confirmed: bool,
        capabilities: &[DeviceCapability],
    ) -> Result<(), Refusal> {
        if !confirmed {
            return Err(Refusal::Unconfirmed);
        }
        let required = required_capability(self.kind.name());
        let held = capabilities
            .iter()
            .any(|capability| json!(capability).as_str() == required);
        let may_pair = self
            .preset
            .is_none_or(|preset| can_confirm(capabilities, preset));
        if held && may_pair {
            Ok(())
        } else {
            Err(Refusal::Capability)
        }
    }

    fn names(&self, subject: &Value) -> bool {
        let ids: Vec<&Value> = match self.kind {
            Kind::PairConfirm => vec![&subject["candidate"]],
            Kind::AccountConnect | Kind::AccountDisconnect | Kind::AccountModeFull => {
                vec![&subject["account"]]
            }
            Kind::DeviceCapabilities => vec![&subject["device"]],
            Kind::DataBackup => Vec::new(),
            Kind::PluginInstall | Kind::PluginUpgrade => {
                vec![&subject["registryId"], &subject["to"]["versionId"]]
            }
        };
        self.ids.len() == ids.len()
            && self
                .ids
                .iter()
                .zip(ids)
                .all(|(asked, named)| named == asked)
            && self
                .preset
                .is_none_or(|preset| subject["preset"] == json!(preset))
    }
}

/// One pending operation as the hub recorded it, checked against what was asked for.
#[derive(Clone)]
pub struct Operation {
    kind: Kind,
    review: Value,
}

impl fmt::Debug for Operation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Operation({})", self.kind.name())
    }
}

impl Operation {
    /// Reads the answer to `operation-review` for the operation `id` that was made for `asked`.
    pub fn read(asked: &Asked, id: &str, received: &[u8]) -> Result<Self, Refusal> {
        let review = jcs::parse_strict(received).map_err(|_| Refusal::Invalid)?;
        let digest = jcs_sha256(&review["subject"]).map_err(|_| Refusal::Invalid)?;
        if review["digest"].is_string() && review["digest"] != digest {
            return Err(Refusal::Digest);
        }
        if !device_api::check_route_response("operation-review", &review) {
            return Err(Refusal::Invalid);
        }
        if review["id"] != id
            || review["kind"] != asked.kind.name()
            || !asked.names(&review["subject"])
        {
            return Err(Refusal::Mismatch);
        }
        Ok(Self {
            kind: asked.kind,
            review,
        })
    }

    /// Gives no device more than this one has, and never changes this one.
    pub fn check_grant(
        &self,
        device: &str,
        capabilities: &[DeviceCapability],
    ) -> Result<(), Refusal> {
        let refused = match self.kind {
            Kind::PairConfirm => self.subject()["candidate"] == device,
            Kind::DeviceCapabilities => {
                self.subject()["device"] == device || !can_grant(capabilities, self.subject())
            }
            _ => false,
        };
        if refused {
            Err(Refusal::Capability)
        } else {
            Ok(())
        }
    }

    pub fn kind(&self) -> Kind {
        self.kind
    }

    pub fn id(&self) -> &str {
        text(&self.review, "id")
    }

    /// The hub's record as it was received, for [`device_api::check_challenge`].
    pub fn review(&self) -> &Value {
        &self.review
    }

    fn subject(&self) -> &Value {
        &self.review["subject"]
    }

    /// How long the hub said this operation still lives.
    pub fn remaining(&self) -> Duration {
        Duration::from_millis(self.review["remainingMs"].as_u64().unwrap_or(0))
    }

    /// When the hub's clock ends this operation.
    pub fn expires_at(&self) -> u64 {
        self.review["expiresAt"].as_u64().unwrap_or(0)
    }

    /// Whether `other` is this very operation, with nothing in it changed.
    pub fn is(&self, other: &Self) -> bool {
        ["id", "kind", "digest", "subject", "expiresAt"]
            .iter()
            .all(|member| self.review[member] == other.review[member])
    }

    /// Whether `other` asks for exactly the same, as a new operation in place of an ended one.
    pub fn asks_the_same_as(&self, other: &Self) -> bool {
        ["kind", "digest"]
            .iter()
            .all(|member| self.review[member] == other.review[member])
    }

    /// Everything the record holds, in the fixed layout of its kind.
    pub fn blocks(&self, clock: &Clock) -> Vec<Block> {
        let subject = self.subject();
        match self.kind {
            Kind::PairConfirm => new_device(subject),
            Kind::AccountConnect => connect(subject),
            Kind::AccountDisconnect => existing_account(
                subject,
                clock,
                "DraftYak stops reading this account and can't send from it any more.",
            ),
            Kind::AccountModeFull => existing_account(
                subject,
                clock,
                "This account can only be read so far. After this, messages can be sent from it \
                 too. Each one still needs your approval.",
            ),
            Kind::DeviceCapabilities => more_rights(subject, clock),
            Kind::DataBackup => vec![Block::Text {
                text: "The hub makes one encrypted backup of its data for this computer.".into(),
            }],
            Kind::PluginInstall | Kind::PluginUpgrade => plugin(subject),
        }
    }
}

fn text<'a>(value: &'a Value, member: &str) -> &'a str {
    value[member].as_str().unwrap_or_default()
}

fn fact(label: &'static str, value: &str) -> Fact {
    Fact {
        label,
        value: Text::line(value),
        note: None,
    }
}

fn noted(label: &'static str, value: &str, note: impl Into<String>) -> Fact {
    Fact {
        note: Some(note.into()),
        ..fact(label, value)
    }
}

fn number(label: &'static str, value: &Value) -> Fact {
    fact(label, &value.to_string())
}

fn moment(label: &'static str, instant: &Value, clock: &Clock) -> Fact {
    let instant = instant.as_u64().unwrap_or(0);
    match clock.here(instant) {
        Some(local) => noted(label, &local.date_time, local.zone),
        None => fact(label, &format!("{instant} ms")),
    }
}

/// A hash in groups of four, which two people can read to each other.
fn hash(label: &'static str, hex: &str) -> Fact {
    let groups: Vec<&str> = (0..hex.len())
        .step_by(4)
        .filter_map(|at| hex.get(at..hex.len().min(at + 4)))
        .collect();
    fact(label, &groups.join(" "))
}

fn keys(subject: &Value) -> [Fact; 2] {
    let approval = base64url_decode(text(subject, "signingKey")).unwrap_or_default();
    [
        hash(
            "Fingerprint of its connection key",
            text(subject, "transportSpkiSha256"),
        ),
        hash("Fingerprint of its approval key", &sha256_hex(&approval)),
    ]
}

fn right(capability: &str) -> &'static str {
    match capability {
        "read" => "read mail and messages",
        "draft" => "write drafts",
        "organize" => "sort and archive",
        "approve" => "approve sending and new devices",
        "admin" => "change accounts, devices and settings",
        _ => "unknown",
    }
}

fn rights<'a>(capabilities: impl IntoIterator<Item = &'a Value>) -> String {
    capabilities
        .into_iter()
        .map(|capability| right(capability.as_str().unwrap_or_default()))
        .collect::<Vec<_>>()
        .join(", ")
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

const CLAIMED_NAME: &str = "The device chose this name. It proves nothing.";

/// The digits stand alone in front, so that no name can pass for them.
fn new_device(subject: &Value) -> Vec<Block> {
    let digits = text(subject, "sas");
    let (first, last) = digits.split_at_checked(3).unwrap_or((digits, ""));
    let mut facts = vec![noted("Name", text(subject, "name"), CLAIMED_NAME)];
    facts.extend(keys(subject));
    facts.extend([
        fact("Device ID", text(subject, "candidate")),
        fact("It may then", &rights(list(&subject["capabilities"]))),
    ]);
    vec![
        Block::Text {
            text: "A device wants to use this hub. Compare these digits with the ones on its \
                   screen."
                .into(),
        },
        Block::Code {
            label: "Digits of this hub",
            groups: vec![first.to_owned(), last.to_owned()],
        },
        Block::Facts { facts },
    ]
}

/// The service and who the account belongs to there. Only the service itself sets these.
fn holder(subject: &Value) -> Vec<Fact> {
    let mut facts = Vec::new();
    if subject["channel"] == "email" {
        let person = people::person(text(subject, "address"), &[]);
        let marks: Vec<&str> = person
            .badges
            .iter()
            .map(|badge| badge.label.as_str())
            .collect();
        facts.push(fact("Service", "Email"));
        facts.push(Fact {
            label: "Address",
            value: person.address,
            note: (!marks.is_empty()).then(|| marks.join(". ")),
        });
        facts.extend(person.decoded.map(|value| Fact {
            label: "Address as it displays",
            value,
            note: None,
        }));
    } else {
        facts.push(fact("Service", "Chat"));
        facts.push(fact(
            "Workspace",
            subject["teamId"].as_str().unwrap_or("None"),
        ));
        facts.push(fact("User", text(subject, "selfUserId")));
    }
    facts.push(fact("Name in DraftYak", text(subject, "alias")));
    facts
}

fn connect(subject: &Value) -> Vec<Block> {
    let full = subject["mode"] == "full";
    let past = match subject["historyLimitDays"].as_u64() {
        Some(1) => "The last day".to_owned(),
        _ => format!("The last {} days", subject["historyLimitDays"]),
    };
    let mut facts = holder(subject);
    facts.extend([
        fact("Mode", if full { "Read and send" } else { "Read only" }),
        fact("Past messages", &past),
        number("Version of the data notice", &subject["disclosureVersion"]),
        fact("Account ID", text(subject, "account")),
        fact("Owner ID", text(subject, "ownerUserId")),
        fact("Connection ID", text(subject, "pluginInstanceId")),
        number("Record version", &subject["v"]),
    ]);
    vec![
        Block::Text {
            text: if full {
                "The hub reads this account from now on, and messages can be sent from it. Each \
                 one needs your approval."
            } else {
                "The hub reads this account from now on. Nothing can be sent from it."
            }
            .into(),
        },
        Block::Facts { facts },
    ]
}

fn existing_account(subject: &Value, clock: &Clock, effect: &str) -> Vec<Block> {
    let mut facts = holder(subject);
    facts.extend([
        moment("Connected since", &subject["createdAt"], clock),
        fact("Account ID", text(subject, "account")),
    ]);
    vec![
        Block::Text {
            text: effect.to_owned(),
        },
        Block::Facts { facts },
    ]
}

fn more_rights(subject: &Value, clock: &Clock) -> Vec<Block> {
    let current = list(&subject["current"]);
    let after = list(&subject["capabilities"]);
    let added = after.iter().filter(|right| !current.contains(right));
    let mut facts = vec![
        noted("Name", text(subject, "name"), CLAIMED_NAME),
        fact("New rights", &rights(added)),
        fact("Rights so far", &rights(current)),
        fact("Rights after this", &rights(after)),
    ];
    facts.extend(keys(subject));
    facts.extend([
        moment("Paired since", &subject["pairedAt"], clock),
        fact("Device ID", text(subject, "device")),
    ]);
    vec![
        Block::Text {
            text: "This device gets rights that it doesn't have yet.".into(),
        },
        Block::Facts { facts },
    ]
}

fn plugin(subject: &Value) -> Vec<Block> {
    let (from, to) = (&subject["from"], &subject["to"]);
    let mut facts = vec![
        fact("Plugin", text(subject, "pluginId")),
        fact(
            "Change",
            match text(subject, "intent") {
                "upgrade" => "Another version",
                "re-enable" => "Switched on again",
                _ => "First use",
            },
        ),
        fact("Version", text(to, "version")),
        fact("Made for app version", text(to, "appVersion")),
        hash("Hash of its files", text(to, "inventoryDigest")),
        hash("Hash of its permissions", text(to, "manifestDigest")),
        hash("Hash of its hosts", text(to, "egressDigest")),
        match to["sendDigest"].as_str() {
            Some(digest) => hash("Hash of how it sends", digest),
            None => fact("Sending", "It declares none"),
        },
        hash("Hash of its functions", text(to, "surfaceDigest")),
        number("Entry number", &to["registryGeneration"]),
        fact("Version ID", text(to, "versionId")),
    ];
    if !from.is_null() {
        facts.extend([
            noted("Version so far", text(from, "version"), text(from, "state")),
            number("Entry number so far", &from["registryGeneration"]),
            fact("Version ID so far", text(from, "versionId")),
        ]);
    }
    facts.extend([
        fact("Plugin entry ID", text(subject, "registryId")),
        fact("Owner ID", text(subject, "ownerUserId")),
        number("Hub epoch", &subject["epoch"]),
        number("Record version", &subject["v"]),
    ]);
    vec![
        Block::Facts { facts },
        Block::Notice {
            tone: Tone::Warning,
            text: "The hub names this plugin's permissions and hosts only by their hashes. They \
                   can't be shown here, so this can't be confirmed in this window."
                .into(),
        },
    ]
}

#[cfg(test)]
pub(crate) mod tests;
