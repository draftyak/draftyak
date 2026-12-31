use super::{
    configure, needs_next_launch, open_main, open_trusted, refuse_download,
    screens::{Screen, held_to, place_on},
};
use crate::{hub_host::HubPhase, window_security::prepare_context};
use std::path::PathBuf;
use tauri::{
    Context,
    test::{MockRuntime, mock_builder},
    webview::DownloadEvent,
};

#[test]
fn neither_window_saves_a_file_that_its_page_asks_for() {
    let mut context: Context<MockRuntime> = tauri::generate_context!(test = true);
    context.config_mut().identifier = "com.draftyak.tests.shell".into();
    let isolation = prepare_context(&mut context).unwrap();
    let app = configure(mock_builder(), isolation).build(context).unwrap();
    for window in [
        open_main(app.handle()).unwrap(),
        open_trusted(app.handle()).unwrap(),
    ] {
        for address in [
            "data:text/plain,DYTEST",
            "https://untrusted.invalid/DYTEST.txt",
        ] {
            let offered = PathBuf::from("DYTEST.txt");
            let mut destination = offered.clone();
            let request = DownloadEvent::Requested {
                url: address.parse().unwrap(),
                destination: &mut destination,
            };
            assert!(!refuse_download(window.as_ref().clone(), request));
            assert_eq!(destination, offered);
        }
    }
}

#[test]
fn only_a_used_up_launch_needs_the_app_started_again() {
    let failed = |code: &str| HubPhase::Failed(code.into());
    assert!(needs_next_launch(&failed("HUB_PAIRING_NEEDS_RESTART")));
    for hub in [
        HubPhase::Off,
        HubPhase::Waiting,
        HubPhase::Ready,
        failed("HUB_KEY_UNAVAILABLE"),
        failed("HUB_ENDED_TOO_OFTEN"),
    ] {
        assert!(!needs_next_launch(&hub), "{hub:?}");
    }
}

fn screen(corner: (f64, f64), size: (f64, f64), scale: f64) -> Screen {
    Screen {
        corner,
        size,
        scale,
    }
}

#[test]
fn a_window_gets_no_larger_than_the_smallest_screen() {
    let large = screen((0.0, 0.0), (2560.0, 1440.0), 1.0);
    let low = screen((2560.0, 0.0), (1366.0, 768.0), 1.0);
    let narrow = screen((0.0, 1440.0), (1920.0, 1800.0), 2.0);
    let wanted = (1200.0, 820.0);
    assert_eq!(held_to(wanted, &[]), wanted);
    assert_eq!(held_to(wanted, &[large]), wanted);
    assert_eq!(held_to(wanted, &[large, low]), (1200.0, 668.0));
    assert_eq!(held_to(wanted, &[large, low, narrow]), (880.0, 668.0));
}

#[test]
fn a_place_names_one_screen_whatever_the_scales_are() {
    let first = screen((0.0, 0.0), (2560.0, 1440.0), 1.0);
    for other in [
        screen((2560.0, 0.0), (1920.0, 1080.0), 1.0),
        screen((2560.0, 0.0), (1920.0, 1080.0), 1.5),
        screen((2560.0, 0.0), (3840.0, 2160.0), 2.0),
        screen((-1920.0, 0.0), (1920.0, 1080.0), 1.5),
        screen((0.0, 1440.0), (1920.0, 1080.0), 1.25),
    ] {
        for all in [[first, other], [other, first]] {
            for wanted in [first, other] {
                let (x, y) = place_on(wanted, &all).unwrap();
                let found: Vec<_> = all
                    .iter()
                    .filter(|one| {
                        let (x, y) = ((x * one.scale).round(), (y * one.scale).round());
                        (one.corner.0..one.corner.0 + one.size.0).contains(&x)
                            && (one.corner.1..one.corner.1 + one.size.1).contains(&y)
                    })
                    .map(|one| one.corner)
                    .collect();
                assert_eq!(found, [wanted.corner], "{wanted:?} of {all:?}");
            }
        }
    }
}
