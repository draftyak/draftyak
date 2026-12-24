use std::collections::BTreeMap;

use draftyak_desktop::{
    approval::{
        render::page::{Desk, PATHS},
        snapshot::{Fetched, Refusal, Review},
        time::Clock,
    },
    window_security::{
        IsolationOrigin, MAIN_LABEL, TRUSTED_LABEL, main_origin, may_navigate, prepare_context,
        trusted_address, trusted_origin,
    },
};
use serde_json::{Value, json};
use tauri::{
    Context, Url, WebviewUrl,
    http::{self, HeaderValue, Method, StatusCode, header},
    test::{MockRuntime, mock_context, noop_assets},
    utils::config::{Csp, FrontendDist, WindowConfig},
};

fn context() -> Context<MockRuntime> {
    tauri::generate_context!(test = true)
}

fn isolation() -> IsolationOrigin {
    prepare_context(&mut context()).unwrap()
}

fn clock() -> Clock {
    Clock::new(1_792_339_320_000, Some("America/New_York"))
}

/// The shared base review, checked and laid out for the approval window.
fn desk() -> Desk {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../spec/vectors/device-api/cases.json"
    ))
    .unwrap();
    let case = vectors["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["id"] == "SendReview-base")
        .unwrap();
    let status = json!({
        "deviceId": "01JAZ3W3B6Q8M2V0G5T9K4X7RJ", "epoch": 1, "confirmed": true,
        "capabilities": ["read", "approve"], "testUpstreams": false
    });
    let review = Review::check(
        "01JAZ3W3B6Q8M2V0G5T9K4X7RC",
        &"a".repeat(64),
        &Fetched {
            status: &serde_json::to_vec(&status).unwrap(),
            review: &serde_json::to_vec(&case["value"]).unwrap(),
            scheduling: None,
            revisions: None,
        },
    );
    assert!(review.is_ok());
    let desk = Desk::default();
    desk.show(review, &clock());
    desk
}

fn trusted_response(
    label: &str,
    request: http::Request<Vec<u8>>,
    isolation: &IsolationOrigin,
) -> http::Response<std::borrow::Cow<'static, [u8]>> {
    draftyak_desktop::window_security::trusted_response(
        label,
        request,
        isolation,
        &desk(),
        &clock(),
    )
}

fn request(method: Method, uri: &str, origin: Option<&str>) -> http::Request<Vec<u8>> {
    let mut builder = http::Request::builder().method(method).uri(uri);
    if let Some(origin) = origin {
        builder = builder.header(header::ORIGIN, origin);
    }
    builder.body(b"ignored request body".to_vec()).unwrap()
}

fn assert_refusal(response: http::Response<std::borrow::Cow<'static, [u8]>>) {
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(&response.body()[..], b"FORBIDDEN");
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.headers()["X-Content-Type-Options"], "nosniff");
}

type Policy = BTreeMap<String, Vec<String>>;

fn directives(policy: &str) -> Policy {
    let mut found = Policy::new();
    for directive in policy.split("; ") {
        let mut words = directive.split(' ').map(str::to_owned);
        let name = words.next().unwrap();
        assert!(found.insert(name, words.collect()).is_none());
    }
    found
}

#[test]
fn installed_policy_adds_only_the_isolation_frame_to_the_declared_one() {
    let mut context = context();
    let schema = match context.pattern() {
        tauri::Pattern::Isolation { schema, .. } => schema.to_string(),
        _ => panic!("compiled isolation pattern is required"),
    };
    let mut expected: Policy = match context.config().app.security.csp.clone() {
        Some(Csp::DirectiveMap(declared)) => declared
            .into_iter()
            .map(|(name, sources)| (name, sources.into()))
            .collect(),
        _ => panic!("the declared policy must list its directives"),
    };
    let isolation = prepare_context(&mut context).unwrap();
    let origin = if cfg!(windows) {
        format!("https://{schema}.localhost")
    } else {
        format!("{schema}://localhost")
    };
    let policy = isolation.csp();
    let installed = directives(&policy);
    expected
        .get_mut("style-src")
        .unwrap()
        .push(installed["style-src"].last().unwrap().clone());
    assert_eq!(expected["style-src"].len(), 2);
    assert!(expected["style-src"][1].starts_with("'sha256-"));
    expected.insert("frame-src".into(), vec![origin.clone()]);
    expected.insert("child-src".into(), vec![origin]);
    expected.insert("worker-src".into(), vec!["'none'".into()]);
    assert_eq!(installed, expected);
    for installed in [
        &context.config().app.security.csp,
        &context.config().app.security.dev_csp,
    ] {
        assert!(matches!(installed, Some(Csp::Policy(value)) if value == &policy));
    }
}

#[test]
fn brownfield_context_cannot_substitute_for_compiled_isolation() {
    let mut context: Context<MockRuntime> = mock_context(noop_assets());
    context.config_mut().app.security.freeze_prototype = true;
    assert_eq!(
        prepare_context(&mut context).err(),
        Some("DESKTOP_ISOLATION_REQUIRED")
    );
}

#[test]
fn unsafe_context_configuration_is_refused_before_startup() {
    let mutations: [fn(&mut Context<MockRuntime>); 6] = [
        |context| context.config_mut().app.security.freeze_prototype = false,
        |context| context.config_mut().app.with_global_tauri = true,
        |context| {
            context.config_mut().build.dev_url =
                Some(Url::parse("https://untrusted.invalid").unwrap())
        },
        |context| {
            context.config_mut().build.frontend_dist = Some(FrontendDist::Url(
                Url::parse("https://untrusted.invalid").unwrap(),
            ))
        },
        |context| {
            context
                .config_mut()
                .app
                .windows
                .push(WindowConfig::default())
        },
        |context| {
            context.config_mut().app.windows.push(WindowConfig {
                url: WebviewUrl::External(Url::parse("https://untrusted.invalid").unwrap()),
                ..WindowConfig::default()
            })
        },
    ];
    for mutation in mutations {
        let mut context = context();
        mutation(&mut context);
        assert_eq!(
            prepare_context(&mut context).err(),
            Some("DESKTOP_SECURITY_CONFIGURATION")
        );
    }
}

#[test]
fn navigation_policy_is_specific_to_each_window_and_document() {
    for path in ["", "/", "/index.html"] {
        assert!(may_navigate(
            MAIN_LABEL,
            &Url::parse(&format!("{}{path}", main_origin())).unwrap()
        ));
    }
    assert!(may_navigate(
        TRUSTED_LABEL,
        &Url::parse(&format!("{}/index.html", trusted_origin())).unwrap()
    ));
    for label in [MAIN_LABEL, TRUSTED_LABEL, "other"] {
        for url in [
            "https://untrusted.invalid/index.html".to_string(),
            format!("{}?next=x", main_origin()),
            format!("{}/index.html?next=x", main_origin()),
            trusted_origin(),
            format!("{}/review.js", trusted_origin()),
            format!("{}/review.json", trusted_origin()),
        ] {
            assert!(!may_navigate(label, &Url::parse(&url).unwrap()));
        }
    }
    assert!(!may_navigate(
        MAIN_LABEL,
        &Url::parse(&format!("{}/index.html", trusted_origin())).unwrap()
    ));
    assert!(!may_navigate(
        TRUSTED_LABEL,
        &Url::parse(&format!("{}/index.html", main_origin())).unwrap()
    ));
    assert!(!may_navigate(
        "other",
        &Url::parse(&format!("{}/index.html", main_origin())).unwrap()
    ));
    for suffix in [":123", ":123/index.html", ".invalid", ".invalid/index.html"] {
        assert!(!may_navigate(
            MAIN_LABEL,
            &Url::parse(&format!("{}{suffix}", main_origin())).unwrap()
        ));
    }
}

#[test]
fn the_approval_policy_allows_only_its_own_origin() {
    let isolation = isolation();
    let policy = isolation.trusted_csp();
    for directive in [
        "default-src 'none'",
        "script-src 'self';",
        "img-src 'none'",
        "connect-src 'self';",
        "worker-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "require-trusted-types-for 'script'",
        "trusted-types 'none'",
    ] {
        assert!(policy.contains(directive), "{directive}");
    }
    assert!(!policy.contains("ipc") && !policy.contains("unsafe"));
}

#[test]
fn trusted_documents_have_fixed_bodies_and_restrictive_response_headers() {
    let isolation = isolation();
    for (path, body, mime) in [
        (
            "/index.html",
            include_bytes!("../approval/index.html").as_slice(),
            "text/html; charset=utf-8",
        ),
        (
            "/review.css",
            include_bytes!("../approval/review.css").as_slice(),
            "text/css; charset=utf-8",
        ),
        (
            "/review.js",
            include_bytes!("../approval/review.js").as_slice(),
            "text/javascript; charset=utf-8",
        ),
    ] {
        for origin in [None, Some(trusted_origin())] {
            let response = trusted_response(
                TRUSTED_LABEL,
                request(
                    Method::GET,
                    &format!("{}{path}", trusted_address()),
                    origin.as_deref(),
                ),
                &isolation,
            );
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(&response.body()[..], body);
            assert_eq!(response.headers()[header::CONTENT_TYPE], mime);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(
                response.headers()[header::CONTENT_SECURITY_POLICY]
                    .to_str()
                    .unwrap(),
                isolation.trusted_csp()
            );
            assert_eq!(response.headers()["X-Content-Type-Options"], "nosniff");
            assert_eq!(response.headers()["Referrer-Policy"], "no-referrer");
            assert_eq!(
                response.headers()["Cross-Origin-Resource-Policy"],
                "same-origin"
            );
        }
    }
}

#[test]
fn the_open_review_is_answered_only_to_the_approval_window() {
    let isolation = isolation();
    let answer = |label: &str, path: &str| {
        trusted_response(
            label,
            request(Method::GET, &format!("{}{path}", trusted_address()), None),
            &isolation,
        )
    };
    let body = |path: &str| -> Value {
        let response = answer(TRUSTED_LABEL, path);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()["X-Content-Type-Options"], "nosniff");
        serde_json::from_slice(response.body()).unwrap()
    };
    let review = body("/review.json");
    assert_eq!(review["state"], "open");
    assert_eq!(review["view"]["fingerprint"], "5CD36DF1");
    assert_eq!(
        review["view"]["message"]["text"],
        json!(["Hello, caf\u{e9}.\n"])
    );
    let moment = body("/clock.json");
    assert_eq!(moment["serial"], review["serial"]);
    assert_eq!(moment["status"]["text"], "Waiting for your approval");
    for label in [MAIN_LABEL, "other", "approval-2", ""] {
        for path in PATHS {
            assert_refusal(answer(label, path));
        }
    }
}

#[test]
fn a_refused_review_leaves_only_its_reason() {
    let desk = desk();
    desk.show(Err(Refusal::ContentMismatch), &clock());
    let response = draftyak_desktop::window_security::trusted_response(
        TRUSTED_LABEL,
        request(
            Method::GET,
            &format!("{}/review.json", trusted_address()),
            None,
        ),
        &isolation(),
        &desk,
        &clock(),
    );
    assert_eq!(
        serde_json::from_slice::<Value>(response.body()).unwrap(),
        json!({
            "state": "refused", "serial": 2, "code": "REVIEW_CONTENT_MISMATCH",
            "text": "The message doesn't match its hash."
        })
    );
}

#[test]
fn trusted_protocol_refuses_wrong_runtime_label_regardless_of_headers() {
    for label in [MAIN_LABEL, "other"] {
        let mut request = request(
            Method::GET,
            &format!("{}/index.html", trusted_address()),
            Some(&trusted_origin()),
        );
        request
            .headers_mut()
            .insert("X-Webview-Label", HeaderValue::from_static("approval"));
        assert_refusal(trusted_response(label, request, &isolation()));
    }
}

#[test]
fn trusted_protocol_refuses_foreign_origins_and_noncanonical_paths() {
    let isolation = isolation();
    let uri = format!("{}/index.html", trusted_address());
    for origin in [
        main_origin(),
        "https://untrusted.invalid".into(),
        "null".into(),
    ] {
        for path in PATHS {
            assert_refusal(trusted_response(
                TRUSTED_LABEL,
                request(
                    Method::GET,
                    &format!("{}{path}", trusted_address()),
                    Some(&origin),
                ),
                &isolation,
            ));
        }
    }
    let mut duplicate = request(Method::GET, &uri, Some(&trusted_origin()));
    duplicate.headers_mut().append(
        header::ORIGIN,
        HeaderValue::from_static("https://untrusted.invalid"),
    );
    assert_refusal(trusted_response(TRUSTED_LABEL, duplicate, &isolation));
    let mut invalid = request(Method::GET, &uri, None);
    invalid
        .headers_mut()
        .insert(header::ORIGIN, HeaderValue::from_bytes(&[0xff]).unwrap());
    assert_refusal(trusted_response(TRUSTED_LABEL, invalid, &isolation));
    for uri in [
        "tauri://localhost/index.html".into(),
        "https://approval.localhost/index.html".into(),
        "https://untrusted.invalid/index.html".into(),
        "tauri://localhost/review.json".into(),
        "https://approval.localhost/review.json".into(),
        format!("{}/", trusted_address()),
        format!("{}/missing.js", trusted_address()),
        format!("{}/ready.js", trusted_address()),
        format!("{}/review.json?serial=1", trusted_address()),
        format!("{}/index.html?next=x", trusted_address()),
        format!("{}/nested/../index.html", trusted_address()),
        format!("{}/%69ndex.html", trusted_address()),
        format!("{}:123/index.html", trusted_address()),
    ] {
        assert_refusal(trusted_response(
            TRUSTED_LABEL,
            request(Method::GET, &uri, None),
            &isolation,
        ));
    }
}

#[test]
fn trusted_documents_do_not_accept_mutating_or_preflight_methods() {
    let isolation = isolation();
    for method in [
        Method::POST,
        Method::PUT,
        Method::DELETE,
        Method::PATCH,
        Method::OPTIONS,
        Method::HEAD,
    ] {
        let response = trusted_response(
            TRUSTED_LABEL,
            request(method, &format!("{}/index.html", trusted_address()), None),
            &isolation,
        );
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(&response.body()[..], b"METHOD_NOT_ALLOWED");
    }
}
