//! One send in the approval window: the checked message, the boxes to tick, the PIN, and what the
//! hub made of the approval. An approval is sent once. When its answer is lost, the hub is asked what
//! it knows, and nothing is sent again.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use draftyak_protocol::{
    device_api,
    flags::FlagCode,
    jcs::parse_strict,
    sign::{base64url_decode, base64url_encode},
    snapshot::Schedule,
    statements::{Statement, parse_statement, send::SendStatement},
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

pub mod hub;
#[cfg(any(feature = "desktop", test))]
mod paired;

use hub::{Failure, Parties, SendHub, Signed};

use super::{
    life::{Life, checkpoint},
    panel::{Block, Button, Fact, Form, Item, Next, Panel, Press, Style, Tone, Work},
    render::{flag_label, status, text::Text},
    snapshot::{Fetched, Refusal, Review},
    time::{Clock, Local, Obstacle, obstacle},
};

const STATEMENT: &str = "approval.send.v1";
const APPROVE: &str = "approve";
const LOOK: &str = "look";
const PIN: &str = "pin";
const PENDING: &str = "PENDING_APPROVAL";
const MIN_PIN: usize = 6;
const MAX_PIN: usize = 64;
/// The hub's own rule: the fifth wrong PIN in a row locks it for a quarter of an hour.
const TRIES: u8 = 5;
const LOCKED_MS: u64 = 15 * 60_000;
/// How far this computer's clock and the hub's may lie apart.
const SKEW_MS: u64 = 120_000;

/// Reads the item over the paired connection and checks it.
pub async fn fetch(hub: &dyn SendHub, outbox: &str) -> Result<Review, Refusal> {
    let unread = |invalid: Refusal| {
        move |failure: Failure| match failure.code {
            "FORBIDDEN" | "HUB_NOT_PAIRED" | "HUB_FORGET_UNFINISHED" => Refusal::NotPermitted,
            "NOT_FOUND" => Refusal::NotFound,
            "HUB_IDENTITY_MISMATCH" | "HUB_OTHER_DEVICE" | "HUB_EARLIER_EPOCH" => {
                Refusal::HubMismatch
            }
            // The connection itself refuses a wrong hash, another item and an answer over the limit.
            "HUB_ANSWER_INVALID" => invalid,
            _ => Refusal::Unavailable,
        }
    };
    let status = unread(Refusal::StatusInvalid);
    let parties = hub.parties().await.map_err(status)?;
    let status = hub.ask("status", None, None).await.map_err(status)?;
    let review = hub.ask("send-review", Some(outbox), None);
    let review = review.await.map_err(unread(Refusal::Invalid))?;
    let scheduling = hub.ask("scheduling", None, None).await.ok();
    Review::check(
        outbox,
        &parties.hub,
        &Fetched {
            status: &status,
            review: &review,
            scheduling: scheduling.as_deref(),
            revisions: None,
        },
    )
}

/// Numbers the readings of one item by when they began, so that an earlier one never replaces what
/// a later one showed.
#[derive(Default)]
struct News(Mutex<Readings>);

#[derive(Default)]
struct Readings {
    begun: u64,
    latest: Option<(u64, Result<Review, Refusal>)>,
}

impl News {
    fn lock(&self) -> MutexGuard<'_, Readings> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn begin(&self) -> u64 {
        let mut readings = self.lock();
        readings.begun += 1;
        readings.begun
    }

    fn put(&self, number: u64, read: Result<Review, Refusal>) {
        self.lock().latest = Some((number, read));
    }

    fn take(&self) -> Option<(u64, Result<Review, Refusal>)> {
        self.lock().latest.take()
    }
}

enum Stage {
    Open(Item),
    /// Nothing can be shown, and why.
    Refused(Refusal),
    /// The hub may have taken the approval of `item`. `why` says why that can't be read now.
    Unknown {
        item: Item,
        why: Option<Refusal>,
    },
    /// The hub took it, or already had one. `known` says whether the item was read since.
    Done {
        item: Item,
        known: bool,
    },
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Change {
    Message,
    State,
}

/// Why an approval didn't come about.
#[derive(Debug, Eq, PartialEq)]
enum Trouble {
    Obstacle(Obstacle),
    /// The hub refused, or was never reached. Nothing was approved.
    Refused(&'static str),
    /// The hub offered something else to sign than what is on show.
    Mismatch,
    /// The hub's clock and this computer's lie too far apart.
    Clock,
    /// The approval went out, and no answer says what became of it.
    Lost,
}

pub type Now = Arc<dyn Fn() -> Clock + Send + Sync>;

pub struct SendPanel {
    hub: Arc<dyn SendHub>,
    outbox: String,
    now: Now,
    life: Life,
    news: Arc<News>,
    /// The number of the reading that is on show.
    read: u64,
    stage: Stage,
    change: Option<Change>,
    problem: Option<String>,
    /// The answer to an approval was lost, so an approval of this item may count already.
    lost: bool,
    ticked: Vec<FlagCode>,
    wrong: u8,
    locked_until: Option<u64>,
}

impl SendPanel {
    /// `read` is what [`fetch`] answered for `outbox`. A refusal is shown in the message's place.
    pub fn new(
        hub: Arc<dyn SendHub>,
        outbox: String,
        read: Result<Review, Refusal>,
        now: Now,
    ) -> Self {
        let item = read.and_then(|review| Item::new(review, &now()));
        Self {
            hub,
            outbox,
            now,
            life: Life::default(),
            news: Arc::default(),
            read: 0,
            stage: item.map_or_else(Stage::Refused, Stage::Open),
            change: None,
            problem: None,
            lost: false,
            ticked: Vec::new(),
            wrong: 0,
            locked_until: None,
        }
    }

    pub fn refusal(&self) -> Option<Refusal> {
        match self.stage {
            Stage::Refused(refusal) => Some(refusal),
            _ => None,
        }
    }

    /// Reads the item again whenever it may have changed, for as long as this panel is open. `tell`
    /// is called when there is something for [`Panel::refresh`].
    pub fn follow<T: Fn() + Send + 'static>(
        &self,
        tell: T,
    ) -> impl Future<Output = ()> + Send + use<T> {
        let (hub, outbox) = (self.hub.clone(), self.outbox.clone());
        let (life, news) = (self.life.clone(), self.news.clone());
        let over = life.clone();
        let reading = async move {
            let mut changes = hub.follow(&outbox);
            while !over.is_over() {
                changes.next().await;
                let number = news.begin();
                news.put(number, fetch(&*hub, &outbox).await);
                tell();
            }
        };
        async move {
            life.run(reading).await;
        }
    }

    /// Takes a reading in and says whether it changed anything on show.
    fn take_in(&mut self, number: u64, read: Result<Review, Refusal>) -> bool {
        if number < self.read {
            return false;
        }
        self.read = number;
        let read = read.and_then(|review| Item::new(review, &(self.now)()));
        let mut change = None;
        let next = match (&self.stage, read) {
            (Stage::Done { .. }, Err(_)) => return false,
            // The hub itself refuses to approve anything else than what is on show.
            (Stage::Open(_) | Stage::Unknown { .. }, Err(Refusal::Unavailable)) => return false,
            (Stage::Refused(old) | Stage::Unknown { why: Some(old), .. }, Err(new))
                if *old == new =>
            {
                return false;
            }
            (_, Err(refusal)) => self.unread(refusal),
            (Stage::Refused(_), Ok(item)) => Stage::Open(item),
            (Stage::Open(old), Ok(new)) if changed(old, &new).is_none() => return false,
            (Stage::Done { item: old, known }, Ok(new))
                if *known && changed(old, &new).is_none() =>
            {
                return false;
            }
            // It no longer waits because the approval counted after all, or the outcome says why.
            (Stage::Open(_) | Stage::Unknown { .. }, Ok(item))
                if self.lost && item.review().state() != PENDING =>
            {
                Stage::Done { item, known: true }
            }
            (Stage::Open(old) | Stage::Unknown { item: old, .. }, Ok(new)) => {
                change = changed(old, &new);
                Stage::Open(new)
            }
            (Stage::Done { .. }, Ok(item)) => Stage::Done { item, known: true },
        };
        // Boxes stay ticked only for the very item they were ticked for.
        if change.is_some() || matches!(self.stage, Stage::Refused(_)) {
            self.ticked.clear();
        }
        (self.stage, self.change, self.problem) = (next, change, None);
        true
    }

    /// What is on show when the item can't be read. That never hides that an approval may count.
    fn unread(&self, why: Refusal) -> Stage {
        match &self.stage {
            Stage::Open(item) | Stage::Unknown { item, .. } if self.lost => Stage::Unknown {
                item: item.clone(),
                why: Some(why),
            },
            _ => Stage::Refused(why),
        }
    }

    /// Reads the item again and says whether that worked.
    async fn look(&mut self) -> bool {
        let number = self.news.begin();
        let read = fetch(&*self.hub, &self.outbox).await;
        let worked = read.is_ok();
        self.take_in(number, read);
        worked
    }

    async fn approve(&mut self, mut press: Press) {
        let Stage::Open(item) = &self.stage else {
            return;
        };
        let item = item.clone();
        (self.problem, self.change) = (None, None);
        let required = item.review().required_acks();
        self.ticked = required
            .iter()
            .filter(|code| press.checks.get(code.as_str()) == Some(&true))
            .copied()
            .collect();
        if self.ticked.len() < required.len() {
            self.problem = Some("Tick every box first.".to_owned());
            return;
        }
        let pin = press.typed.remove(PIN).unwrap_or_default();
        if !(MIN_PIN..=MAX_PIN).contains(&pin.len())
            || !pin.bytes().all(|byte| byte.is_ascii_digit())
        {
            self.problem = Some(format!("Enter your PIN. It has at least {MIN_PIN} digits."));
            return;
        }
        let sent = self.send(item.review(), &pin).await;
        drop((pin, press));
        match sent {
            Ok(()) => {
                (self.wrong, self.locked_until) = (0, None);
                self.stage = Stage::Done { item, known: false };
                self.look().await;
            }
            Err(Trouble::Lost) => {
                self.lost = true;
                self.stage = Stage::Unknown { item, why: None };
                self.look().await;
            }
            Err(trouble) => self.explain(trouble).await,
        }
    }

    /// Asks for a challenge, checks that it is for exactly what is on show, signs it and sends it
    /// with the PIN.
    async fn send(&self, review: &Review, pin: &str) -> Result<(), Trouble> {
        if let Some(obstacle) = obstacle(review, (self.now)().now()) {
            return Err(Trouble::Obstacle(obstacle));
        }
        // Nothing before the approval itself can approve anything, so nothing here is ever lost.
        let refused = |failure: Failure| Trouble::Refused(failure.code);
        let parties = self.hub.parties().await.map_err(refused)?;
        let codes: Vec<_> = review
            .required_acks()
            .iter()
            .map(|code| code.as_str())
            .collect();
        let request = json!({"kind": STATEMENT, "id": self.outbox, "flagsAcked": codes});
        let body = Zeroizing::new(request.to_string().into_bytes());
        let challenge = self.hub.ask("challenge", None, Some(body));
        let challenge = challenge.await.map_err(refused)?;
        let statement =
            challenged(review, &parties, &request, &challenge).ok_or(Trouble::Mismatch)?;
        let now = (self.now)().now();
        if now.saturating_add(SKEW_MS) < statement.iat || now > statement.exp + SKEW_MS {
            return Err(Trouble::Clock);
        }
        if let Some(obstacle) = obstacle(review, now) {
            return Err(Trouble::Obstacle(obstacle));
        }
        let signed = self.hub.sign(statement).map_err(refused)?;
        // A window that was closed while the key was in use sends nothing.
        checkpoint().await;
        let approval = self
            .hub
            .ask("send-approval", None, Some(envelope(&signed, pin)));
        let accepted = approval.await.map_err(|failure| {
            if failure.may_have_applied {
                Trouble::Lost
            } else {
                Trouble::Refused(failure.code)
            }
        })?;
        match parse_strict(&accepted) {
            Ok(accepted) if accepted == json!({"kind": STATEMENT, "id": self.outbox}) => Ok(()),
            _ => Err(Trouble::Lost),
        }
    }

    async fn explain(&mut self, trouble: Trouble) {
        let clock = (self.now)();
        let mut problem = match trouble {
            Trouble::Obstacle(_) => match &self.stage {
                Stage::Open(item) => Some(status(item.review(), &clock).text),
                _ => None,
            },
            Trouble::Lost => None,
            Trouble::Mismatch => Some(
                "The hub offered something else to approve than what is shown here.".to_owned(),
            ),
            Trouble::Clock => Some(
                "This computer's clock and the hub's differ by more than two minutes. Set them \
                 right first."
                    .to_owned(),
            ),
            Trouble::Refused("PIN_INVALID") => {
                self.wrong = self.wrong.saturating_add(1);
                // Another device may have used the PIN too, so the hub can be ahead of this count.
                let left = TRIES.saturating_sub(self.wrong).max(1);
                let tries = if left == 1 { "try" } else { "tries" };
                Some(format!(
                    "The PIN is wrong. At most {left} more {tries} before the hub locks it for 15 \
                     minutes."
                ))
            }
            Trouble::Refused("PIN_LOCKED") => {
                self.wrong = 0;
                // The lock began at or before the first answer that spoke of it.
                let until = self
                    .locked_until
                    .filter(|until| *until > clock.now())
                    .unwrap_or(clock.now() + LOCKED_MS);
                self.locked_until = Some(until);
                Some(match clock.here(until) {
                    Some(Local { date_time, zone }) => format!(
                        "Too many wrong PINs. The hub takes no PIN until {date_time} ({zone}) at \
                         the latest."
                    ),
                    None => "Too many wrong PINs. The hub takes no PIN for 15 minutes.".to_owned(),
                })
            }
            Trouble::Refused("FORBIDDEN") => {
                self.stage = self.unread(Refusal::NotPermitted);
                Some(
                    "The hub doesn't take approvals from this device any more. It may have been \
                     revoked."
                        .to_owned(),
                )
            }
            Trouble::Refused(code) => Some(reason(code)),
        };
        let read = matches!(
            trouble,
            Trouble::Mismatch
                | Trouble::Refused(
                    "STALE"
                        | "ACK_REQUIRED"
                        | "NOT_FOUND"
                        | "DRAFT_LOCKED"
                        | "LOCAL_TIME_MISMATCH"
                        | "POLICY_DENIED"
                        | "HUB_TRUST_CHANGED"
                )
        ) && self.look().await;
        if read
            && trouble == Trouble::Refused("STALE")
            && self.change.is_none()
            && let Stage::Open(item) = &self.stage
            && item.review().state() == PENDING
        {
            // It still waits, but its time is up at the hub, or what the hub knows about it changed.
            // Submitting it again could send it twice if an earlier approval counts after all.
            let again = match item.review().required_users() {
                0 | 1 if !self.lost => " Submit the message again.",
                _ => "",
            };
            problem = Some(format!(
                "The hub no longer takes an approval for this message as it is shown here.{again}"
            ));
        }
        self.problem = match self.stage {
            // The approval before this one counted, and the outcome says so.
            Stage::Done { .. } => None,
            _ if self.lost => problem,
            _ => problem.map(|text| format!("{text} Nothing was approved.")),
        };
    }

    fn ask(&self, item: &Item, clock: &Clock) -> (Vec<Block>, Vec<Button>) {
        let review = item.review();
        let open = obstacle(review, clock.now()).is_none();
        let mut blocks = Vec::new();
        if self.lost {
            let next = match review.required_users() {
                0 | 1 if open && self.problem.is_none() => " You can approve it again.",
                0 | 1 => "",
                _ => " Yours may be recorded already.",
            };
            blocks.push(warning(format!(
                "The hub's answer to an approval was lost, and the message still waits for \
                 approval.{next}"
            )));
        }
        if let Some(change) = self.change {
            blocks.push(warning(match change {
                Change::Message => {
                    "This message was changed while it was open. Read it again before you approve \
                     it."
                }
                Change::State => "This message's state changed while it was open.",
            }));
        }
        blocks.push(Block::Review { view: item.clone() });
        let mut label = "Approve";
        if let Schedule::At {
            not_before, zone, ..
        } = review.snapshot().schedule()
        {
            label = "Approve and schedule";
            if open {
                blocks.extend(scheduled(*not_before, zone, "It will be sent"));
            }
        }
        // Without a way to approve it, there is nothing to tick or to type.
        if open {
            blocks.extend(
                review
                    .required_acks()
                    .iter()
                    .map(|code| self.tick(review, *code)),
            );
            blocks.push(Block::Secret {
                name: PIN,
                label: "PIN",
                hint: Some("Your approval PIN goes to your hub only and isn't kept here."),
                digits: true,
                max: MAX_PIN,
            });
        }
        let button = Button {
            action: APPROVE,
            label,
            style: Style::Main,
            enabled: open,
        };
        (blocks, vec![button])
    }

    fn tick(&self, review: &Review, code: FlagCode) -> Block {
        let details: Vec<_> = review
            .flags()
            .iter()
            .filter(|flag| flag.code == code)
            .collect();
        let label = flag_label(code);
        Block::Check {
            name: code.as_str(),
            label: match details.len() {
                0 | 1 => format!("I have checked this: {label}"),
                count => format!("I have checked all {count}: {label}"),
            },
            detail: match details[..] {
                [flag] => flag.detail.as_deref().map(Text::line),
                _ => None,
            },
            required: true,
            on: self.ticked.contains(&code),
        }
    }
}

fn warning(text: impl Into<String>) -> Block {
    Block::Notice {
        tone: Tone::Warning,
        text: text.into(),
    }
}

/// What a later reading of an item changes for the person who has it open.
fn changed(old: &Item, new: &Item) -> Option<Change> {
    let (old, new) = (old.review(), new.review());
    if old.content_hash() != new.content_hash() || old.flags_hash() != new.flags_hash() {
        Some(Change::Message)
    } else {
        (old.value() != new.value()).then_some(Change::State)
    }
}

/// The hub's statement, when every field of it is about what is on show.
fn challenged(
    review: &Review,
    parties: &Parties,
    request: &Value,
    answer: &[u8],
) -> Option<SendStatement> {
    let challenge = parse_strict(answer).ok()?;
    let context = json!({"hub": parties.hub, "device": parties.device});
    if !device_api::check_challenge(&challenge, review.value(), request, &context) {
        return None;
    }
    let bytes = base64url_decode(challenge["statement"].as_str()?)?;
    match parse_statement(STATEMENT, &bytes)? {
        Statement::Send(statement)
            if statement.epoch == parties.epoch
                && statement.hub == parties.hub
                && statement.device == parties.device
                && statement.outbox == review.snapshot().outbox()
                && statement.content_hash == review.content_hash()
                && statement.flags_hash == review.flags_hash()
                && statement.flags_acked == review.required_acks() =>
        {
            Some(statement)
        }
        _ => None,
    }
}

fn envelope(signed: &Signed, pin: &str) -> Zeroizing<Vec<u8>> {
    let statement = base64url_encode(&signed.statement);
    let signature = base64url_encode(&signed.signature);
    let parts = [
        r#"{"pin":""#,
        pin,
        r#"","signature":""#,
        &signature,
        r#"","statement":""#,
        &statement,
        r#""}"#,
    ];
    // Reserved whole, so that no copy of the PIN is left behind by a growing buffer.
    let length = parts.iter().map(|part| part.len()).sum();
    let mut body = Zeroizing::new(Vec::with_capacity(length));
    for part in parts {
        body.extend_from_slice(part.as_bytes());
    }
    body
}

fn reason(code: &str) -> String {
    match code {
        "CHALLENGE_INVALID" => "The approval took too long, so the hub didn't take it. Try again.",
        "STALE" => "At the hub, the message is no longer in the state that was shown here.",
        "ACK_REQUIRED" => "The hub asks for other acknowledgements than the ones shown here.",
        "NOT_FOUND" => "The hub no longer has this message.",
        "DRAFT_LOCKED" => "Another send of this draft is already approved or under way.",
        "LOCAL_TIME_MISMATCH" => {
            "The send time and the time written in the message don't match. Set the time again."
        }
        "POLICY_DENIED" => "The hub's policy doesn't allow this send.",
        "SCHEDULE_LIMIT" => {
            "This account already has 100 scheduled messages, and the hub takes no more."
        }
        "SCHEDULING_UNAVAILABLE" => {
            "The hub can't work with time zones, so it takes no scheduled message."
        }
        "SIGNATURE_INVALID" => "The hub didn't accept this device's signature.",
        "HUB_IDENTITY_MISMATCH" => "Something else answered at the hub's address.",
        "HUB_NOT_PAIRED"
        | "HUB_TRUST_CHANGED"
        | "HUB_FORGET_UNFINISHED"
        | "HUB_OTHER_DEVICE"
        | "HUB_EARLIER_EPOCH" => "This device's pairing with the hub changed.",
        "UNAVAILABLE"
        | "HUB_ADDRESS_UNKNOWN"
        | "HUB_UNREACHABLE"
        | "HUB_UNANSWERED"
        | "HUB_TIMED_OUT" => "The hub didn't answer. Try again.",
        _ => return format!("The approval couldn't be made ({code})."),
    }
    .to_owned()
}

fn scheduled(instant: u64, zone: &str, label: &'static str) -> Option<Block> {
    let local = Local::at(instant, zone)?;
    Some(Block::Facts {
        facts: vec![Fact {
            label,
            value: Text::line(&local.date_time),
            note: Some(local.zone),
        }],
    })
}

/// What became of an approved message, as far as the hub knows.
fn outcome(item: &Item, known: bool, clock: &Clock) -> (&'static str, Vec<Block>) {
    let review = item.review();
    let ended = status(review, clock).text;
    let (title, tone, text) = match review.state() {
        _ if !known => (
            "Approved",
            Tone::Info,
            "The hub took your approval. How far the message is couldn't be read.",
        ),
        "PENDING_APPROVAL" => (
            "Approval recorded",
            Tone::Info,
            "The hub took your approval. The message still waits for the others who must approve it.",
        ),
        "APPROVED" => (
            "Approved",
            Tone::Info,
            "The hub sends the message in a few seconds. Until then you can take it back in \
             DraftYak's main window.",
        ),
        "SCHEDULED" => (
            "Approved and scheduled",
            Tone::Info,
            "The hub sends the message at its time.",
        ),
        "SENDING" => ("Approved", Tone::Info, "The hub is sending the message."),
        "RETRY_WAIT" => (
            "Approved",
            Tone::Warning,
            "The first try to send the message failed. The hub tries again.",
        ),
        "SENT" => ("Sent", Tone::Info, "The hub sent the message."),
        "UNKNOWN" => (
            "Send outcome unknown",
            Tone::Warning,
            "The hub doesn't know whether the message went out. Look in the sent messages before \
             you send it again.",
        ),
        _ => ("Not sent", Tone::Warning, ended.as_str()),
    };
    let text = text.to_owned();
    let mut blocks = vec![Block::Notice { tone, text }];
    if let Schedule::At {
        not_before, zone, ..
    } = review.snapshot().schedule()
        && review.state() == "SCHEDULED"
    {
        blocks.extend(scheduled(*not_before, zone, "Send time"));
    }
    blocks.push(about(item));
    (title, blocks)
}

/// Which message it is, where the message itself isn't shown.
fn about(item: &Item) -> Block {
    let view = item.view();
    let mut facts = Vec::new();
    if let Some(subject) = &view.subject {
        facts.push(Fact {
            label: "Subject",
            value: subject.clone(),
            note: None,
        });
    }
    if let Some(channel) = &view.channel {
        facts.push(Fact {
            label: "Channel",
            value: channel.name.clone(),
            note: None,
        });
    }
    facts.push(Fact {
        label: "Fingerprint",
        value: Text::line(&view.fingerprint),
        note: None,
    });
    Block::Facts { facts }
}

impl Panel for SendPanel {
    fn form(&self) -> Form {
        let clock = (self.now)();
        let look = |label, style| {
            vec![Button {
                action: LOOK,
                label,
                style,
                enabled: true,
            }]
        };
        let reason = |refusal: Refusal| {
            [
                warning(refusal.explanation()),
                Block::Text {
                    text: refusal.code().to_owned(),
                },
            ]
        };
        let (title, blocks, buttons) = match &self.stage {
            Stage::Open(item) => {
                let (blocks, buttons) = self.ask(item, &clock);
                (item.view().title, blocks, buttons)
            }
            Stage::Refused(refusal) => (
                "This message can't be shown",
                reason(*refusal).into(),
                look("Try again", Style::Plain),
            ),
            Stage::Unknown { item, why } => {
                let mut blocks = vec![warning(
                    "The hub may have taken your approval. This window doesn't send it a second \
                     time. Look again to see what the hub knows.",
                )];
                blocks.extend(why.map(reason).into_iter().flatten());
                blocks.push(about(item));
                (
                    "The hub's answer is missing",
                    blocks,
                    look("Look again", Style::Main),
                )
            }
            Stage::Done { item, known } => {
                let (title, blocks) = outcome(item, *known, &clock);
                let buttons = if *known {
                    Vec::new()
                } else {
                    look("Look again", Style::Plain)
                };
                (title, blocks, buttons)
            }
        };
        Form {
            title,
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            if press.action == APPROVE {
                self.approve(press).await;
            } else {
                self.problem = None;
                self.look().await;
            }
            Next::Again
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        let (number, read) = self.news.take()?;
        self.take_in(number, read).then_some(Next::Again)
    }

    fn closed(&mut self) {
        self.life.end();
    }
}

impl Drop for SendPanel {
    fn drop(&mut self) {
        self.life.end();
    }
}

#[cfg(test)]
mod tests;
