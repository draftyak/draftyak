//! "Pair a device" on the hub's computer: the PIN, the hub's code for as long as its window lives,
//! and then the comparison with the device that used it. The hub ends the window together with the
//! connection it was opened on, so closing the form is what closes the window. A window that ends
//! first leaves the connection open, so the form can't tell that its code is dead.

use std::{
    future::Future,
    net::IpAddr,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use draftyak_protocol::jcs;
use draftyak_transport::{
    device_events::DeviceEvent, device_request::DeviceRequest, payload::Payload,
};
use tokio::{sync::mpsc, task::JoinHandle, time};
use zeroize::Zeroizing;

use crate::{
    admin::{
        Reach,
        differing::Differing,
        panel::{AGAIN, AdminPanel, CLOSE, PIN, Timer, button, notice, pin_field},
    },
    approval::{
        admin_confirm::{Answer, Approver, Failure, explain, passing, pin_fits},
        operation::Asked,
        panel::{Block, Button, Fact, Form, Next, Panel, Press, Style, Tone, Work},
        render::text::Text,
    },
    clipboard::Clipboard,
    transport_adapter::{HubAnswer, HubClient, HubError, HubEvents},
};

const COPY: &str = "copy";
const OPEN: &str = "open";
/// The hub's own limit for a window. It may end one earlier, but never keeps one longer.
const WINDOW: Duration = Duration::from_secs(300);
/// How long the hub's news about a device may arrive after its window ended.
const GRACE: Duration = Duration::from_secs(4);
const RETRY: Duration = Duration::from_secs(1);
/// What a device that is paired with this form may do. The confirmation shows it in words.
const PRESET: &str = "desktop";

/// An opened window at the hub. It ends as soon as this is dropped.
pub trait OpenWindow: Send + 'static {
    fn body(&self) -> &[u8];
    /// Completes when the window is over at the hub, or this computer's trust in the hub ended.
    fn closed(&mut self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

/// An open event stream, which never reopens by itself.
pub trait EventStream: Send + 'static {
    fn next(&mut self) -> Answer<'_, Option<DeviceEvent>>;
}

/// What pairing needs from the hub besides the confirmation.
pub trait PairingHub: Approver {
    /// Sends `body` to `pairing-window` once. The window lasts as long as the answer is kept.
    fn open_window<'a>(&'a self, body: &'a [u8]) -> Answer<'a, Box<dyn OpenWindow>>;
    fn listen(&self, after: Option<String>) -> Answer<'_, Box<dyn EventStream>>;
}

impl OpenWindow for HubAnswer {
    fn body(&self) -> &[u8] {
        self.body()
    }

    fn closed(&mut self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(self.closed())
    }
}

impl EventStream for HubEvents {
    fn next(&mut self) -> Answer<'_, Option<DeviceEvent>> {
        Box::pin(async { Ok(self.next().await?) })
    }
}

impl PairingHub for HubClient {
    fn open_window<'a>(&'a self, body: &'a [u8]) -> Answer<'a, Box<dyn OpenWindow>> {
        Box::pin(async move {
            let request = DeviceRequest::new("pairing-window", None, Some(body))
                .map_err(HubError::Exchange)?;
            Ok(Box::new(self.request(&request).await?) as Box<dyn OpenWindow>)
        })
    }

    fn listen(&self, after: Option<String>) -> Answer<'_, Box<dyn EventStream>> {
        Box::pin(async move {
            Ok(Box::new(self.events(after.as_deref()).await?) as Box<dyn EventStream>)
        })
    }
}

/// What the running window has brought so far.
#[derive(Default)]
struct News {
    ended: Option<Duration>,
    /// The hub named a device and hasn't said yet whether it has digits for it.
    asking: bool,
    device: Option<AdminPanel>,
}

fn news(shared: &Mutex<News>) -> MutexGuard<'_, News> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The hub's code on this screen. Dropping it ends the window at the hub.
struct Shown {
    code: Zeroizing<String>,
    hub_id: String,
    addresses: Vec<String>,
    ends: Duration,
    news: Arc<Mutex<News>>,
    window: JoinHandle<()>,
    events: JoinHandle<()>,
    asking: JoinHandle<()>,
    copied: bool,
    /// The form was drawn again since the code ended.
    told: bool,
}

impl Drop for Shown {
    fn drop(&mut self) {
        for work in [&self.window, &self.events, &self.asking] {
            work.abort();
        }
    }
}

enum Stage {
    Pin,
    Code(Shown),
    Over,
    Closed,
}

pub struct PairingPanel {
    reach: Reach,
    clipboard: Arc<dyn Clipboard>,
    timer: Timer,
    stage: Stage,
    problem: Option<String>,
}

impl PairingPanel {
    pub fn new(reach: Reach, clipboard: Arc<dyn Clipboard>, timer: Timer) -> Self {
        Self {
            reach,
            clipboard,
            timer,
            stage: Stage::Pin,
            problem: None,
        }
    }

    async fn show_code(&mut self, pin: &str) {
        match self.window(pin).await {
            Ok(shown) => self.stage = Stage::Code(shown),
            Err(failure) => self.problem = Some(explain(failure.code)),
        }
    }

    async fn window(&self, pin: &str) -> Result<Shown, Failure> {
        if !pin_fits(pin) {
            return Err(Failure::refused("PIN_FORMAT"));
        }
        let hub = self.reach.hub().map_err(Failure::refused)?;
        // Listening starts before the window, so that no device is too quick for it.
        let mut stream = hub.listen(None).await?;
        let Some(DeviceEvent::Ready { cursor }) = stream.next().await? else {
            return Err(Failure::refused("HUB_ANSWER_INVALID"));
        };
        let asked_at = self.timer.now();
        let body = Zeroizing::new([r#"{"pin":""#, pin, r#"","role":"device"}"#].concat());
        let window = hub.open_window(body.as_bytes()).await?;
        let (code, hub_id, addresses) = read_code(window.body(), &hub.names()?.hub)?;
        let news = Arc::new(Mutex::new(News::default()));
        let (named, names) = mpsc::unbounded_channel();
        let first = Waiting {
            hub: hub.clone(),
            timer: self.timer.clone(),
            differing: self.reach.differing(),
            news: news.clone(),
        };
        Ok(Shown {
            code,
            hub_id,
            addresses,
            ends: asked_at + WINDOW,
            window: tokio::spawn(hold(window, self.timer.clone(), news.clone())),
            events: tokio::spawn(follow(hub, stream, cursor, named)),
            asking: tokio::spawn(first.find(names)),
            news,
            copied: false,
            told: false,
        })
    }
}

/// The code, its hub's `DYK-` ID and the addresses in it, for the paired hub only.
fn read_code(body: &[u8], hub: &str) -> Result<(Zeroizing<String>, String, Vec<String>), Failure> {
    const INVALID: Failure = Failure::refused("HUB_ANSWER_INVALID");
    let answer = jcs::parse_strict(body).map_err(|_| INVALID)?;
    let code = Zeroizing::new(answer["pairingCode"].as_str().ok_or(INVALID)?.to_owned());
    // Its end is on the hub's clock. Here it ends with the connection, or after the hub's limit.
    let payload = Payload::decode(&code, 0).map_err(|error| Failure::refused(error.code()))?;
    let pin: String = payload
        .hub_pin()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if pin != hub {
        return Err(Failure::refused("PAIR_CODE_OTHER_HUB"));
    }
    let hub_id = payload.preview().hub_id;
    Ok((code, hub_id, payload.native_addresses().to_vec()))
}

/// Keeps the window open until the hub ends it.
async fn hold(mut window: Box<dyn OpenWindow>, timer: Timer, shared: Arc<Mutex<News>>) {
    window.closed().await;
    drop(window);
    news(&shared).ended = Some(timer.now());
}

/// Passes on every device that the hub names, also over a stream that broke in between.
async fn follow(
    hub: Arc<dyn PairingHub>,
    mut stream: Box<dyn EventStream>,
    cursor: String,
    named: mpsc::UnboundedSender<String>,
) {
    let mut after = Some(cursor);
    loop {
        match stream.next().await {
            Ok(Some(DeviceEvent::Event { cursor, kind, ids })) => {
                after = Some(cursor);
                if kind == "devices.changed" {
                    for id in ids {
                        let _ = named.send(id);
                    }
                }
            }
            Ok(Some(DeviceEvent::Ready { cursor })) => after = Some(cursor),
            Ok(Some(DeviceEvent::Reset { .. })) => after = None,
            Ok(None) | Err(_) => {
                stream = loop {
                    time::sleep(RETRY).await;
                    if let Ok(stream) = hub.listen(after.clone()).await {
                        break stream;
                    }
                }
            }
        }
    }
}

/// The search for the first device that the hub has digits for. A later one never takes its place.
struct Waiting {
    hub: Arc<dyn PairingHub>,
    timer: Timer,
    differing: Differing,
    news: Arc<Mutex<News>>,
}

impl Waiting {
    /// The hub refuses a comparison for every device that isn't waiting for one, so asking tells.
    /// While it can't answer, the same devices are asked about again.
    async fn find(self, mut names: mpsc::UnboundedReceiver<String>) {
        let mut open: Vec<Asked> = Vec::new();
        loop {
            let first = if open.is_empty() {
                let Some(id) = names.recv().await else {
                    return;
                };
                Some(id)
            } else {
                time::sleep(RETRY).await;
                None
            };
            let more = std::iter::from_fn(|| names.try_recv().ok());
            for id in first.into_iter().chain(more) {
                if let Ok(asked) = Asked::new("pair-confirm", &[id], Some(PRESET))
                    && !open.contains(&asked)
                {
                    open.push(asked);
                }
            }
            news(&self.news).asking = !open.is_empty();
            for asked in std::mem::take(&mut open) {
                let (hub, timer) = (self.hub.clone(), self.timer.clone());
                match AdminPanel::open(hub, timer, self.differing.clone(), asked.clone()).await {
                    Ok(device) => {
                        news(&self.news).device = Some(device);
                        return;
                    }
                    Err(code) if passing(code) => open.push(asked),
                    Err(_) => {}
                }
            }
            news(&self.news).asking = !open.is_empty();
        }
    }
}

/// Whether only programs on this computer can reach `address`.
fn local_only(address: &str) -> bool {
    let host = address.rsplit_once(':').map_or(address, |(host, _)| host);
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<IpAddr>() {
        Ok(ip) => ip.is_loopback(),
        Err(_) => host == "localhost" || host.ends_with(".localhost"),
    }
}

fn line(label: &'static str, value: &str) -> Fact {
    Fact {
        label,
        value: Text::line(value),
        note: None,
    }
}

impl Shown {
    fn is_over(&self) -> bool {
        news(&self.news).ended.is_some()
    }

    fn blocks(&self, timer: &Timer) -> Vec<Block> {
        if self.is_over() {
            return vec![notice(
                Tone::Info,
                "The code was used or has ended. Looking for the device.",
            )];
        }
        let mut facts = vec![
            line("Pairing code", &self.code),
            Fact {
                note: Some("The other device has to show the same ID.".to_owned()),
                ..line("Hub ID", &self.hub_id)
            },
        ];
        facts.extend(self.addresses.iter().map(|address| Fact {
            note: local_only(address).then(|| "This computer only".to_owned()),
            ..line("Address in the code", address)
        }));
        let mut blocks = vec![
            Block::Text {
                text: "Bring this code to the other device, copy it there and choose Paste \
                       pairing code in DraftYak. It works once, and only while this window is \
                       open. Give it to nobody else."
                    .into(),
            },
            Block::Facts { facts },
        ];
        if self.addresses.iter().all(|address| local_only(address)) {
            blocks.push(notice(
                Tone::Warning,
                "This code only works on this computer. Another computer needs an address of \
                 this hub on your network, and the hub has none yet.",
            ));
        }
        blocks.push(notice(
            Tone::Info,
            format!(
                "The code ends at {}, or after three wrong tries. Make a new one if the other \
                 device doesn't take it, or if that device shows six digits and nothing happens \
                 here.",
                timer.shows(self.ends)
            ),
        ));
        if self.copied {
            blocks.push(notice(
                Tone::Info,
                "The code was copied on this computer only.",
            ));
        }
        blocks
    }

    fn buttons(&self) -> Vec<Button> {
        if self.is_over() {
            Vec::new()
        } else {
            vec![button(COPY, "Copy code", Style::Main)]
        }
    }
}

impl Panel for PairingPanel {
    fn form(&self) -> Form {
        let cancel = button(CLOSE, "Cancel", Style::Plain);
        let again = |style| button(AGAIN, "Make a new code", style);
        let (blocks, buttons) = match &self.stage {
            Stage::Pin => (
                vec![
                    Block::Text {
                        text: "DraftYak makes a code that connects one other device to this hub. \
                               You compare six digits before the device can do anything."
                            .into(),
                    },
                    pin_field(),
                ],
                vec![button(OPEN, "Show the code", Style::Main), cancel],
            ),
            Stage::Code(shown) => {
                let mut buttons = shown.buttons();
                buttons.extend([again(Style::Plain), cancel]);
                (shown.blocks(&self.timer), buttons)
            }
            Stage::Over => (
                vec![notice(
                    Tone::Warning,
                    "The code has ended. It lasts five minutes and allows three tries. No device \
                     was confirmed. If the other device shows six digits, pair it again with a \
                     new code.",
                )],
                vec![again(Style::Main), button(CLOSE, "Close", Style::Plain)],
            ),
            Stage::Closed => (Vec::new(), vec![button(CLOSE, "Close", Style::Main)]),
        };
        Form {
            title: "Pair a device",
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting: matches!(self.stage, Stage::Code(_)),
        }
    }

    fn press(&mut self, mut press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match (press.action.as_str(), &mut self.stage) {
                (CLOSE, _) => {
                    self.closed();
                    return Next::Close;
                }
                (OPEN, Stage::Pin) => {
                    let pin = press.typed.remove(PIN).unwrap_or_default();
                    self.show_code(&pin).await;
                }
                (COPY, Stage::Code(shown)) if !shown.is_over() => {
                    shown.copied = self.clipboard.copy(shown.code.clone()).await.is_ok();
                    if !shown.copied {
                        self.problem = Some("The code couldn't be copied. Try again.".to_owned());
                    }
                }
                (AGAIN, Stage::Code(_) | Stage::Over) => self.stage = Stage::Pin,
                _ => {}
            }
            Next::Again
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        let Stage::Code(shown) = &mut self.stage else {
            return None;
        };
        let now = self.timer.now();
        let (device, asking, ended) = {
            let mut news = news(&shown.news);
            if now >= shown.ends {
                // Whatever the hub's clock says, the code ends here.
                shown.window.abort();
                news.ended.get_or_insert(shown.ends);
            }
            (news.device.take(), news.asking, news.ended)
        };
        if let Some(device) = device {
            self.closed();
            return Some(Next::Open(Box::new(device)));
        }
        if now.saturating_sub(ended?) >= GRACE && !asking {
            self.stage = Stage::Over;
            return Some(Next::Again);
        }
        (!std::mem::replace(&mut shown.told, true)).then_some(Next::Again)
    }

    /// Cancel, the closed window, another matter and Quit all end the code this way.
    fn closed(&mut self) {
        self.stage = Stage::Closed;
    }
}

/// Opens "Pair a device" for the tray and every other native caller.
#[cfg(any(feature = "desktop", all(test, feature = "desktop-tests")))]
pub fn open<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), &'static str> {
    use tauri::Manager;

    let reach = app.try_state::<Reach>().ok_or("HUB_NOT_READY")?;
    let clipboard = app
        .try_state::<Arc<dyn Clipboard>>()
        .ok_or("HUB_NOT_READY")?;
    reach.show(Box::new(PairingPanel::new(
        reach.inner().clone(),
        clipboard.inner().clone(),
        Timer::system(),
    )))
}

#[cfg(test)]
pub(crate) mod tests;
