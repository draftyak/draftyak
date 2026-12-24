use draftyak_desktop::{
    approval::{render::page::Desk, snapshot::Refusal},
    quit::{
        flow::Page,
        site::{LABEL, SCHEME, Site},
    },
    shell, window_security,
};
use serde_json::{Value, json};
use tauri::{
    App, Context, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    http::{HeaderMap, Response},
    ipc::{CallbackFn, InvokeBody},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder},
    webview::InvokeRequest,
};

fn app() -> App<MockRuntime> {
    let mut context: Context<MockRuntime> = tauri::generate_context!(test = true);
    context.config_mut().identifier = "com.draftyak.tests.shell".into();
    let isolation = window_security::prepare_context(&mut context).unwrap();
    shell::configure(mock_builder(), isolation)
        .build(context)
        .unwrap()
}

fn invoke(
    window: &WebviewWindow<MockRuntime>,
    origin: &str,
    command: &str,
    body: Value,
) -> Result<Value, Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: Url::parse(origin).unwrap(),
            body: InvokeBody::Json(body),
            headers: HeaderMap::new(),
            invoke_key: INVOKE_KEY.into(),
        },
    )
    .map(|response| response.deserialize().unwrap())
}

// Every Tauri app registers these for itself.
const PLUGIN_COMMANDS: [&str; 4] = [
    "plugin:app|version",
    "plugin:event|listen",
    "plugin:webview|create_webview_window",
    "plugin:window|close",
];

/// The permission layer refuses a call before any command or argument is looked at.
#[track_caller]
fn assert_not_permitted(answer: Result<Value, Value>) {
    let refusal = answer.unwrap_err();
    assert!(
        refusal
            .as_str()
            .is_some_and(|text| text.contains("not allowed")),
        "{refusal}"
    );
}

fn state(window: &WebviewWindow<MockRuntime>) -> Value {
    invoke(
        window,
        &window_security::main_origin(),
        "shell_state",
        json!({}),
    )
    .unwrap()
}

#[test]
fn each_window_may_load_the_address_that_it_opens_at() {
    let app = app();
    let (main, trusted) = if cfg!(windows) {
        (
            "https://tauri.localhost/",
            "https://approval.localhost/index.html",
        )
    } else {
        ("tauri://localhost", "approval://localhost/index.html")
    };
    for (window, address) in [
        (shell::open_main(app.handle()).unwrap(), main),
        (shell::open_trusted(app.handle()).unwrap(), trusted),
    ] {
        let url = window.url().unwrap();
        assert_eq!(url.as_str(), address);
        assert!(window_security::may_navigate(window.label(), &url));
    }
}

#[test]
fn compiled_main_capability_allows_only_local_mode_selection() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    assert_eq!(state(&main), json!({"mode": null}));
    for mode in ["hub", "connect"] {
        assert_eq!(
            invoke(
                &main,
                &window_security::main_origin(),
                "shell_select_mode",
                json!({"mode": mode}),
            )
            .unwrap(),
            json!({"mode": mode})
        );
        assert_eq!(state(&main), json!({"mode": mode}));
    }
}

#[test]
fn remote_request_origin_cannot_use_the_main_capability() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    for command in ["shell_state", "shell_select_mode"] {
        assert_not_permitted(invoke(
            &main,
            "https://untrusted.invalid",
            command,
            json!({"mode": "hub"}),
        ));
    }
    assert_eq!(state(&main), json!({"mode": null}));
}

#[test]
fn local_origin_does_not_grant_an_unlisted_window_a_capability() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let other = WebviewWindowBuilder::new(&app, "other", WebviewUrl::App("index.html".into()))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for command in ["shell_state", "shell_select_mode"] {
        assert_not_permitted(invoke(
            &other,
            &window_security::main_origin(),
            command,
            json!({"mode": "hub"}),
        ));
    }
    assert_eq!(state(&main), json!({"mode": null}));
}

#[test]
fn approval_window_has_no_shell_or_native_approval_commands() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let approval = shell::open_trusted(app.handle()).unwrap();
    for origin in [
        window_security::trusted_origin(),
        window_security::main_origin(),
    ] {
        for command in [
            "shell_state",
            "shell_select_mode",
            "approve",
            "confirm",
            "open_trusted",
        ]
        .into_iter()
        .chain(PLUGIN_COMMANDS)
        {
            assert_not_permitted(invoke(&approval, &origin, command, json!({"mode": "hub"})));
        }
    }
    assert_eq!(state(&main), json!({"mode": null}));
}

#[test]
fn a_review_opens_the_one_approval_window_and_the_next_one_reuses_it() {
    let app = app();
    shell::open_main(app.handle()).unwrap();
    let desk = app.state::<Desk>();
    for (round, refusal) in [(1, Refusal::Unavailable), (2, Refusal::ItemMismatch)] {
        let window = shell::show_review(app.handle(), Err(refusal)).unwrap();
        assert_eq!(window.label(), window_security::TRUSTED_LABEL);
        assert_eq!(app.webview_windows().len(), 2);
        assert!(desk.current().is_none());
        assert_eq!(desk.clear(), round * 2);
    }
}

#[test]
fn quit_window_has_no_commands_on_its_own_pages() {
    let mut context: Context<MockRuntime> = tauri::generate_context!(test = true);
    context.config_mut().identifier = "com.draftyak.tests.quit".into();
    let isolation = window_security::prepare_context(&mut context).unwrap();
    // With a registered scheme its pages count as the app's own.
    let builder =
        mock_builder().register_uri_scheme_protocol(SCHEME, |_, _| Response::new(Vec::new()));
    let app = shell::configure(builder, isolation).build(context).unwrap();
    let main = shell::open_main(app.handle()).unwrap();
    let page = Site::default().show(1, &Page::Stopping);
    let own = Url::parse(&page).unwrap();
    let quit = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(own))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for origin in [page, window_security::main_origin()] {
        for command in ["shell_state", "shell_select_mode", "quit", "choose"]
            .into_iter()
            .chain(PLUGIN_COMMANDS)
        {
            assert_not_permitted(invoke(&quit, &origin, command, json!({"mode": "hub"})));
        }
    }
    assert_eq!(state(&main), json!({"mode": null}));
}

#[test]
fn main_label_does_not_authorize_a_different_local_document() {
    let app = app();
    let url: Url = format!("{}/index.html", window_security::trusted_origin())
        .parse()
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::External(url))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for command in ["shell_state", "shell_select_mode"] {
        let error = invoke(
            &main,
            &window_security::trusted_origin(),
            command,
            json!({"mode": "hub"}),
        )
        .unwrap_err();
        assert_eq!(error, json!("SHELL_FORBIDDEN"));
    }
}

#[test]
fn malformed_modes_and_unknown_commands_cannot_mutate_selection() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    for body in [
        json!({}),
        json!({"mode": null}),
        json!({"mode": 1}),
        json!({"mode": "Hub"}),
        json!({"mode": "approve"}),
    ] {
        let refusal = invoke(
            &main,
            &window_security::main_origin(),
            "shell_select_mode",
            body,
        )
        .unwrap_err();
        assert!(
            refusal
                .as_str()
                .is_some_and(|text| text.starts_with("invalid args `mode`")),
            "{refusal}"
        );
        assert_eq!(state(&main), json!({"mode": null}));
    }
    for command in ["unknown", "approve", "confirm", "open_trusted"]
        .into_iter()
        .chain(PLUGIN_COMMANDS)
    {
        assert_not_permitted(invoke(
            &main,
            &window_security::main_origin(),
            command,
            json!({}),
        ));
    }
    assert_eq!(state(&main), json!({"mode": null}));
}

#[test]
fn selection_is_fresh_for_each_application() {
    {
        let app = app();
        let main = shell::open_main(app.handle()).unwrap();
        invoke(
            &main,
            &window_security::main_origin(),
            "shell_select_mode",
            json!({"mode": "hub"}),
        )
        .unwrap();
        assert_eq!(state(&main), json!({"mode": "hub"}));
    }
    let app = app();
    assert_eq!(
        state(&shell::open_main(app.handle()).unwrap()),
        json!({"mode": null})
    );
}
