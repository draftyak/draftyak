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

use self::{record::Record, wanted::Wanted};
use super::{
    panel::{Block, Fact, Tone},
    render::{people, text::Text},
    time::Clock,
};

mod export;
pub(crate) mod network;
mod policy;
mod record;
mod secrets;
pub mod wanted;

/// The kinds that have a layout. Every other kind is refused before the hub is asked.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    PairConfirm,
    AccountConnect,
    AccountDisconnect,
    AccountModeFull,
    RoutingLoosen,
    AutoDraftEnable,
    BindAddressAdd,
    AdvertisedAddressesSet,
    DeviceCapabilities,
    DataExport,
    DataBackup,
    PluginInstall,
    PluginUpgrade,
    ToolSecretSet,
    PinChange,
}

impl Kind {
    pub const ALL: [Self; 15] = [
        Self::PairConfirm,
        Self::AccountConnect,
        Self::AccountDisconnect,
        Self::AccountModeFull,
        Self::RoutingLoosen,
        Self::AutoDraftEnable,
        Self::BindAddressAdd,
        Self::AdvertisedAddressesSet,
        Self::DeviceCapabilities,
        Self::DataExport,
        Self::DataBackup,
        Self::PluginInstall,
        Self::PluginUpgrade,
        Self::ToolSecretSet,
        Self::PinChange,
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
            Self::RoutingLoosen => "policy.routing-loosen",
            Self::AutoDraftEnable => "policy.auto-draft-enable",
            Self::BindAddressAdd => "access.bind-address-add",
            Self::AdvertisedAddressesSet => "access.advertised-addresses-set",
            Self::DeviceCapabilities => "security.device-capabilities",
            Self::DataExport => "data.export",
            Self::DataBackup => "data.backup",
            Self::PluginInstall => "plugin.install",
            Self::PluginUpgrade => "plugin.upgrade",
            Self::ToolSecretSet => "tool.secret-set",
            Self::PinChange => "security.pin-change",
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

    /// Whether the hub needs a secret for this kind before it gives out the challenge.
    pub fn takes_secret(self) -> bool {
        matches!(self, Self::ToolSecretSet | Self::PinChange)
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::PairConfirm => "Confirm a new device",
            Self::AccountConnect => "Connect an account",
            Self::AccountDisconnect => "Disconnect an account",
            Self::AccountModeFull => "Allow sending from an account",
            Self::RoutingLoosen => "Let an AI provider read an account",
            Self::AutoDraftEnable => "Turn on automatic drafts",
            Self::BindAddressAdd => "Open an address for devices",
            Self::AdvertisedAddressesSet => "Set the addresses in pairing codes",
            Self::DeviceCapabilities => "Give a device more rights",
            Self::DataExport => "Export an account",
            Self::DataBackup => "Back up this hub",
            Self::PluginInstall => "Install a plugin",
            Self::PluginUpgrade => "Update a plugin",
            Self::ToolSecretSet => "Store a provider's key",
            Self::PinChange => "Change your PIN",
        }
    }

    pub fn action(self) -> &'static str {
        match self {
            Self::PairConfirm => "Confirm device",
            Self::AccountConnect => "Connect",
            Self::AccountDisconnect => "Disconnect",
            Self::AccountModeFull => "Allow sending",
            Self::RoutingLoosen => "Allow this provider",
            Self::AutoDraftEnable => "Turn on",
            Self::BindAddressAdd => "Open this address",
            Self::AdvertisedAddressesSet => "Set the addresses",
            Self::DeviceCapabilities => "Give these rights",
            Self::DataExport => "Export",
            Self::DataBackup => "Back up",
            Self::PluginInstall => "Install",
            Self::PluginUpgrade => "Update",
            Self::ToolSecretSet => "Store this key",
            Self::PinChange => "Change the PIN",
        }
    }

    pub fn accepted(self) -> &'static str {
        match self {
            Self::PairConfirm => "The device is confirmed and can use this hub now.",
            Self::AccountConnect => "The hub accepted this and connects the account.",
            Self::AccountDisconnect => {
                "The hub accepted this. It cancels the account's waiting messages, deletes what it \
                 stored from it and gives up its access."
            }
            Self::AccountModeFull => {
                "Messages can be sent from this account now. Each one still needs your approval."
            }
            Self::RoutingLoosen => "This provider can be asked for drafts for this account now.",
            Self::AutoDraftEnable => {
                "DraftYak now drafts what is new in this account by itself. No draft is sent \
                 without your approval."
            }
            Self::BindAddressAdd => {
                "The hub opens this address now. If a device still can't connect, a firewall on the \
                 hub's computer may block it."
            }
            Self::AdvertisedAddressesSet => "New pairing codes follow this setting now.",
            Self::DeviceCapabilities => "The device has the rights that were shown.",
            Self::DataExport => "The hub accepted this and prepares the export.",
            Self::DataBackup => {
                "The hub accepted this and makes the backup. DraftYak asks where to save it once it \
                 is ready."
            }
            Self::PluginInstall | Self::PluginUpgrade => "The hub accepted this.",
            Self::ToolSecretSet => "The hub stored the key, encrypted.",
            Self::PinChange => "The new PIN counts from now on. The old one doesn't any more.",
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
    /// The record holds something that its layout has no place or no words for.
    Layout,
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
            Self::Layout => "OPERATION_NOT_SHOWN",
            Self::Unconfirmed => "DEVICE_NOT_CONFIRMED",
            Self::Capability => "DEVICE_CAPABILITY_MISSING",
        }
    }
}

/// What a caller asks for: a kind, IDs and, for a new device, the rights it gets. Nothing else
/// ever comes from outside native code, which adds the value that some kinds also need.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Asked {
    kind: Kind,
    ids: Vec<String>,
    preset: Option<ConfirmationPreset>,
    wanted: Option<Wanted>,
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
            wanted: None,
        };
        match Wanted::sample(asked.kind) {
            Some(sample) => asked.clone().with(sample).map(|_| asked),
            None => asked.checked(),
        }
    }

    /// The same with the value that its kind needs, for a caller in native code.
    pub fn with(self, wanted: Wanted) -> Result<Self, Refusal> {
        Self {
            wanted: Some(wanted),
            ..self
        }
        .checked()
    }

    fn checked(self) -> Result<Self, Refusal> {
        if device_api::check_route_request("new-operation", Some(&self.request())) {
            Ok(self)
        } else {
            Err(Refusal::Request)
        }
    }

    pub fn kind(&self) -> Kind {
        self.kind
    }

    /// Whether the owner still has to enter the value that this kind needs.
    pub fn lacks_value(&self) -> bool {
        self.wanted.is_none() && Wanted::sample(self.kind).is_some()
    }

    /// The body of `new-operation`.
    pub fn request(&self) -> Value {
        let mut request = json!({"kind": self.kind.name(), "ids": self.ids});
        if let Some(preset) = self.preset {
            request["preset"] = json!(preset);
        }
        if let Some(wanted) = &self.wanted {
            request[wanted.member()] = wanted.value();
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
            Kind::AccountConnect
            | Kind::AccountDisconnect
            | Kind::AccountModeFull
            | Kind::DataExport => vec![&subject["account"]],
            Kind::RoutingLoosen | Kind::AutoDraftEnable => {
                vec![&subject["account"], &subject["instance"]]
            }
            Kind::DeviceCapabilities => vec![&subject["device"]],
            Kind::BindAddressAdd
            | Kind::AdvertisedAddressesSet
            | Kind::DataBackup
            | Kind::PinChange => Vec::new(),
            Kind::PluginInstall | Kind::PluginUpgrade => {
                vec![&subject["registryId"], &subject["to"]["versionId"]]
            }
            Kind::ToolSecretSet => vec![&subject["instanceId"]],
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
            && self
                .wanted
                .as_ref()
                .is_none_or(|wanted| subject[wanted.member()] == wanted.value())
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
        let operation = Self {
            kind: asked.kind,
            review,
        };
        match operation.layout(&Clock::new(0, None)) {
            Some(_) => Ok(operation),
            None => Err(Refusal::Layout),
        }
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
        self.review["id"].as_str().unwrap_or_default()
    }

    /// The hub's record as it was received, for [`device_api::check_challenge`].
    pub fn review(&self) -> &Value {
        &self.review
    }

    fn subject(&self) -> &Value {
        &self.review["subject"]
    }

    /// The new device's ID and the digits that the owner compares. No other kind has any.
    pub fn comparison(&self) -> Option<[&str; 2]> {
        let subject = self.subject();
        (self.kind == Kind::PairConfirm)
            .then(|| [&subject["candidate"], &subject["sas"]])
            .map(|pair| pair.map(|value| value.as_str().unwrap_or_default()))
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
        self.layout(clock).unwrap_or_default()
    }

    /// `None` for a record that this layout can't show in full. The clock doesn't change that.
    fn layout(&self, clock: &Clock) -> Option<Vec<Block>> {
        let subject = &Record::new(self.subject());
        let blocks = match self.kind {
            Kind::PairConfirm => new_device(subject)?,
            Kind::AccountConnect => connect(subject)?,
            Kind::AccountDisconnect => {
                let mut blocks = existing_account(
                    subject,
                    clock,
                    "DraftYak stops reading this account and can't send from it any more.",
                )?;
                blocks.push(Block::Notice {
                    tone: Tone::Warning,
                    text: "The hub also deletes everything it stored from this account, your \
                           drafts included, cancels its messages that still wait to be sent and \
                           gives up its access. This can't be undone. The account itself keeps \
                           its messages."
                        .into(),
                });
                blocks
            }
            Kind::AccountModeFull => existing_account(
                subject,
                clock,
                "This account can only be read so far. After this, messages can be sent from it \
                 too. Each one still needs your approval.",
            )?,
            Kind::RoutingLoosen => policy::allow_provider(subject, clock)?,
            Kind::AutoDraftEnable => policy::automatic_drafts(subject, clock)?,
            Kind::BindAddressAdd => network::open_address(subject)?,
            Kind::AdvertisedAddressesSet => network::code_addresses(subject)?,
            Kind::DeviceCapabilities => more_rights(subject, clock)?,
            Kind::DataExport => export::account(subject)?,
            Kind::DataBackup if subject["scope"] == "backup" => vec![Block::Text {
                text: "The hub makes one encrypted backup of all that it keeps itself, such as \
                       accounts, devices, drafts and settings. Your mail and chats aren't in it: a \
                       restored hub fetches them again. Only your recovery code opens the backup."
                    .into(),
            }],
            Kind::DataBackup => return None,
            Kind::PluginInstall | Kind::PluginUpgrade => plugin(subject)?,
            Kind::ToolSecretSet => secrets::provider_key(subject)?,
            Kind::PinChange => secrets::pin_change(subject)?,
        };
        subject.was_read_in_full().then_some(blocks)
    }
}

pub(crate) fn fact(label: &'static str, value: &str) -> Fact {
    Fact {
        label,
        value: Text::line(value),
        note: None,
    }
}

pub(crate) fn noted(label: &'static str, value: &str, note: impl Into<String>) -> Fact {
    Fact {
        note: Some(note.into()),
        ..fact(label, value)
    }
}

fn number(label: &'static str, value: &Value) -> Fact {
    fact(label, &value.to_string())
}

pub(crate) fn moment(label: &'static str, instant: &Value, clock: &Clock) -> Fact {
    let instant = instant.as_u64().unwrap_or(0);
    match clock.here(instant) {
        Some(local) => noted(label, &local.date_time, local.zone),
        None => fact(label, &format!("{instant} ms")),
    }
}

/// A hash or a key in groups of four, which two people can read to each other.
pub(crate) fn hash(label: &'static str, hex: &str) -> Fact {
    let groups: Vec<&str> = (0..hex.len())
        .step_by(4)
        .filter_map(|at| hex.get(at..hex.len().min(at + 4)))
        .collect();
    fact(label, &groups.join(" "))
}

fn keys(subject: &Record) -> [Fact; 2] {
    let approval = base64url_decode(subject.text("signingKey")).unwrap_or_default();
    [
        hash(
            "Fingerprint of its connection key",
            subject.text("transportSpkiSha256"),
        ),
        hash("Fingerprint of its approval key", &sha256_hex(&approval)),
    ]
}

pub fn right(capability: &str) -> Option<&'static str> {
    Some(match capability {
        "read" => "read mail and messages",
        "draft" => "write drafts",
        "organize" => "sort and archive",
        "approve" => "approve sending and new devices",
        "admin" => "change accounts, devices and settings",
        _ => return None,
    })
}

pub(crate) fn rights<'a>(capabilities: impl IntoIterator<Item = &'a Value>) -> Option<String> {
    let rights: Option<Vec<_>> = capabilities
        .into_iter()
        .map(|capability| right(capability.as_str()?))
        .collect();
    Some(rights?.join(", "))
}

pub(crate) const CLAIMED_NAME: &str = "The device chose this name. It proves nothing.";
const PROVIDER_NAME: &str = "The name in DraftYak's settings. It proves nothing.";

/// The digits stand alone in front, so that no name can pass for them.
fn new_device(subject: &Record) -> Option<Vec<Block>> {
    if subject["role"] != "device" {
        return None;
    }
    let digits = subject.text("sas");
    let (first, last) = digits.split_at_checked(3).unwrap_or((digits, ""));
    let mut facts = vec![noted("Name", subject.text("name"), CLAIMED_NAME)];
    facts.extend(keys(subject));
    facts.extend([
        fact("Device ID", subject.text("candidate")),
        fact(
            "Confirmed as",
            match subject.text("preset") {
                "desktop" => "A computer",
                "mobile" => "A phone or tablet",
                "cli" => "A command line",
                _ => return None,
            },
        ),
        fact("It may then", &rights(subject.list("capabilities"))?),
    ]);
    Some(vec![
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
    ])
}

/// What tells an address or a host from one that only looks like it, for the note beside it.
fn marks(badges: &[people::Badge]) -> Option<String> {
    let marks: Vec<&str> = badges.iter().map(|badge| badge.label.as_str()).collect();
    (!marks.is_empty()).then(|| marks.join(". "))
}

/// The service and who the account belongs to there. Only the service itself sets these.
fn holder(subject: &Record) -> Option<Vec<Fact>> {
    let mut facts = Vec::new();
    match subject.text("channel") {
        "email" => {
            let person = people::person(subject.text("address"), &[]);
            facts.push(fact("Service", "Email"));
            facts.push(Fact {
                label: "Address",
                value: person.address,
                note: marks(&person.badges),
            });
            facts.extend(person.decoded.map(|value| Fact {
                label: "Address as it displays",
                value,
                note: None,
            }));
        }
        "chat" => {
            facts.push(fact("Service", "Chat"));
            facts.push(fact(
                "Workspace",
                subject["teamId"].as_str().unwrap_or("None"),
            ));
            facts.push(fact("User", subject.text("selfUserId")));
        }
        _ => return None,
    }
    facts.push(fact("Name in DraftYak", subject.text("alias")));
    Some(facts)
}

fn connect(subject: &Record) -> Option<Vec<Block>> {
    let full = match subject.text("mode") {
        "full" => true,
        "read_only" => false,
        _ => return None,
    };
    let past = match subject["historyLimitDays"].as_u64()? {
        1 => "The last day".to_owned(),
        days => format!("The last {days} days"),
    };
    let mut facts = holder(subject)?;
    facts.extend([
        fact("Mode", if full { "Read and send" } else { "Read only" }),
        fact("Past messages", &past),
        number("Version of the data notice", &subject["disclosureVersion"]),
        fact("Account ID", subject.text("account")),
        fact("Owner ID", subject.text("ownerUserId")),
        fact("Connection ID", subject.text("pluginInstanceId")),
        number("Record version", &subject["v"]),
    ]);
    Some(vec![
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
    ])
}

fn existing_account(subject: &Record, clock: &Clock, effect: &str) -> Option<Vec<Block>> {
    let mut facts = holder(subject)?;
    facts.extend([
        moment("Connected since", &subject["createdAt"], clock),
        fact("Account ID", subject.text("account")),
    ]);
    Some(vec![
        Block::Text {
            text: effect.to_owned(),
        },
        Block::Facts { facts },
    ])
}

fn more_rights(subject: &Record, clock: &Clock) -> Option<Vec<Block>> {
    let current = subject.list("current");
    let after = subject.list("capabilities");
    let added = after.iter().filter(|right| !current.contains(right));
    let mut facts = vec![
        noted("Name", subject.text("name"), CLAIMED_NAME),
        fact("New rights", &rights(added)?),
        fact("Rights so far", &rights(current)?),
        fact("Rights after this", &rights(after)?),
    ];
    facts.extend(keys(subject));
    facts.extend([
        moment("Paired since", &subject["pairedAt"], clock),
        fact("Device ID", subject.text("device")),
    ]);
    Some(vec![
        Block::Text {
            text: "This device gets rights that it doesn't have yet.".into(),
        },
        Block::Facts { facts },
    ])
}

fn plugin(subject: &Record) -> Option<Vec<Block>> {
    let mut facts = vec![
        fact("Plugin", subject.text("pluginId")),
        fact(
            "Change",
            match subject.text("intent") {
                "install" => "First use",
                "upgrade" => "Another version",
                "re-enable" => "Switched on again",
                _ => return None,
            },
        ),
        fact("Version", subject.text("to.version")),
        fact("Made for app version", subject.text("to.appVersion")),
        hash("Hash of its files", subject.text("to.inventoryDigest")),
        hash("Hash of its permissions", subject.text("to.manifestDigest")),
        hash("Hash of its hosts", subject.text("to.egressDigest")),
        match subject["to.sendDigest"].as_str() {
            Some(digest) => hash("Hash of how it sends", digest),
            None => fact("Sending", "It declares none"),
        },
        hash("Hash of its functions", subject.text("to.surfaceDigest")),
        number("Entry number", &subject["to.registryGeneration"]),
        fact("Version ID", subject.text("to.versionId")),
    ];
    if !subject["from"].is_null() {
        facts.extend([
            noted(
                "Version so far",
                subject.text("from.version"),
                subject.text("from.state"),
            ),
            number("Entry number so far", &subject["from.registryGeneration"]),
            fact("Version ID so far", subject.text("from.versionId")),
        ]);
    }
    facts.extend([
        fact("Plugin entry ID", subject.text("registryId")),
        fact("Owner ID", subject.text("ownerUserId")),
        number("Hub epoch", &subject["epoch"]),
        number("Record version", &subject["v"]),
    ]);
    Some(vec![
        Block::Facts { facts },
        Block::Notice {
            tone: Tone::Warning,
            text: "The hub names this plugin's permissions and hosts only by their hashes. They \
                   can't be shown here, so this can't be confirmed in this window."
                .into(),
        },
    ])
}

#[cfg(test)]
pub(crate) mod tests;
