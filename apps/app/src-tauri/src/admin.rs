//! Operations that the owner confirms with the PIN in the approval window. A caller names a kind
//! and IDs; everything that is shown comes from the paired hub.

#[cfg(any(feature = "desktop", test))]
pub mod devices;
#[cfg(any(feature = "desktop", test))]
pub mod differing;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod door;
#[cfg(any(feature = "desktop", test))]
pub mod extensions;
#[cfg(any(feature = "desktop", test))]
pub mod panel;
#[cfg(any(feature = "desktop", test))]
pub mod removal;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod removal_door;
#[cfg(any(feature = "desktop", test))]
mod secrets;
#[cfg(any(feature = "desktop", test))]
pub mod slack_tokens;
#[cfg(any(feature = "desktop", test))]
pub mod wanted;

#[cfg(any(feature = "desktop", test))]
pub use reach::*;

#[cfg(any(feature = "desktop", test))]
mod reach {
    use std::sync::Arc;

    use super::{
        differing::Differing,
        panel::{AdminPanel, Timer},
        slack_tokens::SlackTokens,
        wanted::WantedPanel,
    };
    use crate::{
        approval::{operation::Asked, panel::Panel},
        pairing_hub::PairingHub,
    };

    type Hub = dyn Fn() -> Option<Arc<dyn PairingHub>> + Send + Sync;
    type Show = dyn Fn(Box<dyn Panel>) -> Result<(), &'static str> + Send + Sync;

    /// Where native code finds the paired hub and the approval window, and what the owner found
    /// different so far.
    #[derive(Clone)]
    pub struct Reach {
        hub: Arc<Hub>,
        show: Arc<Show>,
        differing: Differing,
    }

    impl Reach {
        pub fn new(
            hub: impl Fn() -> Option<Arc<dyn PairingHub>> + Send + Sync + 'static,
            show: impl Fn(Box<dyn Panel>) -> Result<(), &'static str> + Send + Sync + 'static,
        ) -> Self {
            Self {
                hub: Arc::new(hub),
                show: Arc::new(show),
                differing: Differing::default(),
            }
        }

        /// The paired hub right now.
        pub fn hub(&self) -> Result<Arc<dyn PairingHub>, &'static str> {
            (self.hub)().ok_or("HUB_NOT_READY")
        }

        pub fn show(&self, panel: Box<dyn Panel>) -> Result<(), &'static str> {
            (self.show)(panel)
        }

        pub fn differing(&self) -> Differing {
            self.differing.clone()
        }
    }

    /// Makes the operation that `asked` names and opens the approval window for it. When the owner
    /// still has to enter something for it, the window asks for that first. Native callers use
    /// this, and the main window's command does too.
    pub async fn open(reach: &Reach, asked: Asked) -> Result<(), &'static str> {
        let (hub, timer, differing) = (reach.hub()?, Timer::system(), reach.differing());
        let panel: Box<dyn Panel> = if asked.lacks_value() {
            Box::new(WantedPanel::open(hub, timer, differing, asked).await?)
        } else {
            Box::new(AdminPanel::open(hub, timer, differing, asked).await?)
        };
        present(reach, panel).await
    }

    /// Opens the approval window for the two tokens that the hub's Slack connection `flow` needs.
    pub async fn open_slack_tokens(reach: &Reach, flow: String) -> Result<(), &'static str> {
        let panel = SlackTokens::open(reach.hub()?, Timer::system(), flow).await?;
        present(reach, Box::new(panel)).await
    }

    /// As [`open`], for an operation that needs no such entry and that the app has to go on with.
    /// `follow` gets its id once the hub has taken it, or may have, and must not wait.
    pub async fn open_and_follow(
        reach: &Reach,
        asked: Asked,
        follow: impl FnOnce(String) + Send + 'static,
    ) -> Result<(), &'static str> {
        let (hub, timer, differing) = (reach.hub()?, Timer::system(), reach.differing());
        let panel = AdminPanel::open(hub, timer, differing, asked).await?;
        present(reach, Box::new(panel.followed_by(follow))).await
    }

    pub(super) async fn present(reach: &Reach, panel: Box<dyn Panel>) -> Result<(), &'static str> {
        let reach = reach.clone();
        tokio::task::spawn_blocking(move || reach.show(panel))
            .await
            .unwrap_or(Err("APPROVAL_WINDOW_UNAVAILABLE"))
    }
}

/// Whether `next` may only take a window that is free. A form that asks for a key takes the place of
/// a finished form and of no other. Once it is open, `open_panel` keeps its place.
#[cfg(any(feature = "desktop", all(test, feature = "desktop-tests")))]
fn has_to_wait(
    next: &crate::approval::panel::Form,
    shown: Option<&crate::approval::panel::Form>,
) -> bool {
    let is_over = shown.is_some_and(|form| {
        let mut buttons = form.buttons.iter();
        !form.waiting && buttons.all(|button| button.action == panel::CLOSE)
    });
    crate::approval::secret::is_asked_for(next) && !is_over
}

/// Lets the main window and the tray open these forms from now on. `hub` is the paired hub's
/// client for as long as there is one. `show` puts a panel into the approval window and may wait for
/// it, so nothing here runs in an event handler.
#[cfg(any(feature = "desktop", all(test, feature = "desktop-tests")))]
pub fn install<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    hub: impl Fn() -> Option<std::sync::Arc<crate::transport_adapter::HubClient>>
    + Send
    + Sync
    + 'static,
    show: impl Fn(
        &tauri::AppHandle<R>,
        Box<dyn crate::approval::panel::Panel>,
    ) -> Result<(), &'static str>
    + Send
    + Sync
    + 'static,
) {
    use tauri::Manager;

    let handle = app.clone();
    let hub = std::sync::Arc::new(hub);
    let listing = hub.clone();
    let reach = Reach::new(
        move || Some(hub()? as std::sync::Arc<dyn crate::pairing_hub::PairingHub>),
        move |panel| {
            let desk = handle.try_state::<crate::approval::desk::Desk>();
            let shown = desk.and_then(|desk| desk.shown()).map(|(_, form)| form);
            if has_to_wait(&panel.form(), shown.as_deref()) {
                crate::shell::open_panel_if_free(&handle, panel)
            } else {
                show(&handle, panel)
            }
        },
    );
    let (behind, tokens) = (reach.clone(), reach.clone());
    let door = door::Door::new(move |asked| {
        let reach = behind.clone();
        async move { open(&reach, asked).await }
    });
    app.manage(door.with_slack_tokens(move |flow| {
        let reach = tokens.clone();
        async move { open_slack_tokens(&reach, flow).await }
    }));
    let behind = reach.clone();
    app.manage(removal_door::RemovalDoor::new(move |id| {
        let (hub, reach) = (listing(), behind.clone());
        async move { removal::open(hub.ok_or("HUB_NOT_READY")?, reach, id).await }
    }));
    app.manage(reach);
}

#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
