//! One backup from its approval to the saved file, with a hub in memory and a real folder.

use std::{
    cell::{Cell, RefCell},
    env, fs,
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
    process,
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};

use draftyak_desktop::backup::{
    Around, Output, Refusal, Step, private_file, record, run, suggested_name,
};
use draftyak_protocol::{
    device_api::backup::BACKUP_PART_BYTES, hash::sha256_hex, sign::base64url_encode,
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

const OPERATION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DEVICE: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const NAME: &str = "DraftYak backup 2026-12-28 16-41.dyb";
/// Nothing that the page or a log could get may hold this.
const CANARY: &str = "dytest-private-folder";
const HOUR: Duration = Duration::from_secs(3_600);

struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = env::temp_dir().join(format!("{CANARY}-{}-{number}", process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn target(&self) -> PathBuf {
        self.0.join(NAME)
    }

    fn names(&self) -> Vec<String> {
        let entries = fs::read_dir(&self.0).unwrap();
        let mut names: Vec<_> = entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// What the hub does with one request instead of answering it.
type Fault = Box<dyn Fn(&App, &Asked) -> Option<Result<Value, &'static str>>>;

#[derive(Clone, Debug, PartialEq)]
enum Asked {
    File,
    Part(u64),
}

/// The app and its hub. The hub gives the next part or the one before again, as the contract says.
struct App {
    bytes: Vec<u8>,
    preparing: Cell<u32>,
    next: Cell<u64>,
    last: Cell<Option<u64>>,
    deleted: Cell<bool>,
    fault: Fault,
    asked: RefCell<Vec<Asked>>,
    /// The answers of the dialog, the last one first.
    places: RefCell<Vec<Result<PathBuf, Refusal>>>,
    offered: RefCell<Vec<String>>,
    again: Cell<bool>,
    waited: RefCell<Vec<Duration>>,
    /// The hour went by while the app waited for its user.
    gone: Cell<bool>,
    pauses: RefCell<Vec<Duration>>,
    steps: RefCell<Vec<Step>>,
    /// Called off once this many steps were told.
    stop_after: Cell<usize>,
    /// How many bytes the disk still takes.
    room: Cell<Option<usize>>,
    /// Whether it says so once it takes no more.
    honest: Cell<bool>,
    place: fn(&Path, &Path) -> io::Result<()>,
}

fn place(from: &Path, to: &Path) -> io::Result<()> {
    if fs::symlink_metadata(to).is_ok() {
        return Err(ErrorKind::AlreadyExists.into());
    }
    fs::rename(from, to)
}

impl App {
    fn new(bytes: Vec<u8>, first: Result<PathBuf, Refusal>) -> Self {
        Self {
            bytes,
            preparing: Cell::new(0),
            next: Cell::new(0),
            last: Cell::new(None),
            deleted: Cell::new(false),
            fault: Box::new(|_, _| None),
            asked: RefCell::default(),
            places: RefCell::new(vec![first]),
            offered: RefCell::default(),
            again: Cell::new(false),
            waited: RefCell::default(),
            gone: Cell::new(false),
            pauses: RefCell::default(),
            steps: RefCell::default(),
            stop_after: Cell::new(usize::MAX),
            room: Cell::new(None),
            honest: Cell::new(true),
            place,
        }
    }

    fn faulty(
        mut self,
        fault: impl Fn(&App, &Asked) -> Option<Result<Value, &'static str>> + 'static,
    ) -> Self {
        self.fault = Box::new(fault);
        self
    }

    fn run(&self) -> Result<(), Refusal> {
        let ended = run(self, OPERATION, DEVICE, NAME);
        let told = format!("{:?} {:?} {ended:?}", self.steps, self.asked);
        assert!(!told.contains(CANARY), "{told}");
        ended
    }

    fn length(&self) -> u64 {
        self.bytes.len() as u64
    }

    fn file(&self) -> Value {
        if self.preparing.get() > 0 {
            self.preparing.set(self.preparing.get() - 1);
            return json!({"state": "preparing", "id": OPERATION, "device": DEVICE});
        }
        json!({
            "state": "ready",
            "id": OPERATION,
            "device": DEVICE,
            "byteLength": self.length(),
            "sha256": sha256_hex(&self.bytes),
            "remainingMs": 3_600_000,
        })
    }

    fn part(&self, offset: u64) -> Result<Value, &'static str> {
        if self.deleted.get() {
            return Err("NOT_FOUND");
        }
        if offset != self.next.get() && Some(offset) != self.last.get() {
            return Err("STALE");
        }
        let end = self.length().min(offset + BACKUP_PART_BYTES);
        self.last.set(Some(offset));
        self.next.set(end);
        self.deleted.set(offset == self.length());
        let data = &self.bytes[usize::try_from(offset).unwrap()..usize::try_from(end).unwrap()];
        Ok(json!({"id": OPERATION, "offset": offset, "data": base64url_encode(data)}))
    }
}

impl Around for App {
    fn ask(
        &self,
        route: &'static str,
        id: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<Zeroizing<Vec<u8>>, &'static str> {
        let asked = match (route, id, body) {
            ("backup-file", Some(OPERATION), None) => Asked::File,
            ("backup-part", None, Some(body)) => {
                let request: Value = serde_json::from_slice(body).unwrap();
                assert_eq!(request["id"], OPERATION);
                Asked::Part(request["offset"].as_u64().unwrap())
            }
            other => panic!("{other:?}"),
        };
        self.asked.borrow_mut().push(asked.clone());
        let answer = (self.fault)(self, &asked).unwrap_or_else(|| match asked {
            _ if self.gone.get() => Err("NOT_FOUND"),
            Asked::File => Ok(self.file()),
            Asked::Part(offset) => self.part(offset),
        })?;
        Ok(Zeroizing::new(answer.to_string().into_bytes()))
    }

    fn choose(&self, name: &str) -> Result<PathBuf, Refusal> {
        self.offered.borrow_mut().push(name.to_owned());
        self.places.borrow_mut().pop().unwrap()
    }

    fn again(&self, within: Duration) -> bool {
        self.waited.borrow_mut().push(within);
        let again = self.again.get() && !self.places.borrow().is_empty();
        self.gone.set(!again);
        again
    }

    fn pause(&self, time: Duration) {
        self.pauses.borrow_mut().push(time);
    }

    fn stopped(&self) -> bool {
        self.steps.borrow().len() >= self.stop_after.get()
    }

    fn tell(&self, step: Step) {
        self.steps.borrow_mut().push(step);
    }

    fn create(&self, path: &Path) -> io::Result<Box<dyn Output>> {
        let output = private_file(path)?;
        Ok(match self.room.get() {
            Some(room) => Box::new(Small {
                output,
                room,
                honest: self.honest.get(),
            }),
            None => output,
        })
    }

    fn place(&self, from: &Path, to: &Path) -> io::Result<()> {
        (self.place)(from, to)
    }
}

/// A disk that gets full.
struct Small {
    output: Box<dyn Output>,
    room: usize,
    honest: bool,
}

impl Write for Small {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let fits = self.room.min(bytes.len());
        if fits == 0 && !self.honest {
            return Ok(bytes.len());
        }
        if fits == 0 {
            return Err(ErrorKind::StorageFull.into());
        }
        let written = self.output.write(&bytes[..fits])?;
        self.room -= written;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

impl Output for Small {
    fn settle(&mut self) -> io::Result<()> {
        self.output.settle()
    }
}

/// Two whole parts and a short one.
fn bytes() -> Vec<u8> {
    let length = 2 * BACKUP_PART_BYTES + 77;
    (0..length).map(|byte| (byte % 251) as u8).collect()
}

fn part_at(number: u64) -> Asked {
    Asked::Part(number * BACKUP_PART_BYTES)
}

/// What the tests below have in common: nothing was saved, nothing is left and the hub was never
/// told that its copy may go.
fn assert_nothing(app: &App, folder: &Folder) {
    assert_eq!(folder.names(), Vec::<String>::new());
    assert!(!app.asked.borrow().contains(&Asked::Part(app.length())));
    assert!(!app.deleted.get());
    assert!(!app.steps.borrow().contains(&Step::Saved));
}

#[test]
fn a_backup_is_saved_whole_and_then_the_hub_may_delete_its_copy() {
    let folder = Folder::new();
    let app = App::new(bytes(), Ok(folder.target()));
    app.preparing.set(2);
    assert_eq!(app.run(), Ok(()));
    assert!(fs::read(folder.target()).unwrap() == app.bytes);
    assert_eq!(folder.names(), [NAME]);
    assert!(app.deleted.get());
    assert_eq!(*app.offered.borrow(), [NAME]);
    let end = Asked::Part(app.length());
    let parts = [part_at(0), part_at(1), part_at(2), end];
    assert_eq!(app.asked.borrow()[..3], [const { Asked::File }; 3]);
    assert_eq!(app.asked.borrow()[3..], parts);
    let saving = |percent| Step::Saving {
        percent,
        silent: false,
    };
    assert_eq!(
        *app.steps.borrow(),
        [
            Step::Making { silent: false },
            Step::Choosing,
            saving(0),
            saving(49),
            saving(99),
            Step::Saved,
        ]
    );
}

#[test]
fn a_backup_of_one_byte_and_of_whole_parts_only_is_saved() {
    for length in [
        1,
        BACKUP_PART_BYTES - 1,
        BACKUP_PART_BYTES,
        2 * BACKUP_PART_BYTES,
    ] {
        let folder = Folder::new();
        let bytes = vec![7; usize::try_from(length).unwrap()];
        let app = App::new(bytes, Ok(folder.target()));
        assert_eq!(app.run(), Ok(()), "{length}");
        assert_eq!(fs::metadata(folder.target()).unwrap().len(), length);
        assert!(app.deleted.get());
    }
}

#[test]
fn closing_the_dialog_writes_nothing_and_the_user_may_choose_again() {
    let folder = Folder::new();
    let app = App::new(bytes(), Err(Refusal::NoPlace));
    assert_eq!(app.run(), Err(Refusal::Gone), "the hour went by");
    assert_eq!(*app.waited.borrow(), [HOUR]);
    assert_eq!(
        app.steps.borrow().last(),
        Some(&Step::Waiting(Refusal::NoPlace))
    );
    let asked = app.asked.borrow().clone();
    assert_eq!(asked, [Asked::File, Asked::File], "no part was fetched");
    assert_nothing(&app, &folder);

    let app = App::new(bytes(), Ok(folder.target()));
    app.places.borrow_mut().push(Err(Refusal::NoDialog));
    app.places.borrow_mut().push(Err(Refusal::NoPlace));
    app.again.set(true);
    assert_eq!(app.run(), Ok(()));
    assert_eq!(folder.names(), [NAME]);
    assert_eq!(app.offered.borrow().len(), 3);
}

#[test]
fn a_backup_waits_for_its_place_as_long_as_the_hub_keeps_it() {
    let folder = Folder::new();
    // The computer slept: an hour went by here, but not at the hub.
    let app = App::new(bytes(), Ok(folder.target())).faulty(|app, _| {
        app.gone.replace(false).then(|| {
            app.again.set(true);
            let mut file = app.file();
            file["remainingMs"] = 1.into();
            Ok(file)
        })
    });
    app.places.borrow_mut().push(Err(Refusal::NoPlace));
    assert_eq!(app.run(), Ok(()));
    assert_eq!(folder.names(), [NAME]);
    assert_eq!(*app.waited.borrow(), [HOUR, Duration::from_secs(2)]);
    let waiting = Step::Waiting(Refusal::NoPlace);
    assert_eq!(app.steps.borrow()[2..5], [waiting, waiting, Step::Choosing]);
}

#[test]
fn a_file_that_is_there_stays_and_another_name_can_be_chosen() {
    let folder = Folder::new();
    fs::write(folder.target(), "mine").unwrap();
    let other = folder.0.join("other.dyb");
    let app = App::new(bytes(), Ok(other.clone()));
    app.places.borrow_mut().push(Ok(folder.target()));
    app.again.set(true);
    assert_eq!(app.run(), Ok(()));
    assert!(
        app.steps
            .borrow()
            .contains(&Step::Waiting(Refusal::NameTaken))
    );
    assert_eq!(fs::read_to_string(folder.target()).unwrap(), "mine");
    assert!(fs::read(other).unwrap() == app.bytes);
}

#[test]
fn a_file_that_appears_meanwhile_is_not_replaced() {
    let folder = Folder::new();
    let target = folder.target();
    let app = App::new(bytes(), Ok(folder.target())).faulty(move |_, asked| {
        if *asked == part_at(2) {
            fs::write(&target, "mine").unwrap();
        }
        None
    });
    assert_eq!(app.run(), Err(Refusal::NameTaken));
    assert_eq!(folder.names(), [NAME]);
    assert_eq!(fs::read_to_string(folder.target()).unwrap(), "mine");
    assert!(!app.deleted.get());
}

#[test]
fn a_place_that_can_not_be_written_is_said_before_anything_is_fetched() {
    let folder = Folder::new();
    let app = App::new(bytes(), Ok(folder.0.join("missing").join(NAME)));
    app.run().unwrap_err();
    let steps = app.steps.borrow();
    assert_eq!(steps.last(), Some(&Step::Waiting(Refusal::NotWritable)));
    drop(steps);
    assert_eq!(*app.asked.borrow(), [Asked::File, Asked::File]);
    assert_nothing(&app, &folder);
}

#[test]
fn a_full_disk_leaves_nothing_behind() {
    for room in [
        0,
        1000,
        2 * usize::try_from(BACKUP_PART_BYTES).unwrap() + 76,
    ] {
        let folder = Folder::new();
        let app = App::new(bytes(), Ok(folder.target()));
        app.room.set(Some(room));
        assert_eq!(app.run(), Err(Refusal::NoSpace), "{room}");
        assert_nothing(&app, &folder);
    }
}

#[test]
fn a_disk_that_loses_a_part_without_a_word_is_noticed() {
    let folder = Folder::new();
    let app = App::new(bytes(), Ok(folder.target()));
    app.room.set(Some(1000));
    app.honest.set(false);
    assert_eq!(app.run(), Err(Refusal::NotWritable));
    assert_nothing(&app, &folder);
}

#[test]
fn nobody_else_can_read_an_unfinished_backup() {
    let folder = Folder::new();
    let unfinished = folder.0.join("draftyak-unfinished-1.part");
    let app = App::new(bytes(), Ok(folder.target())).faulty(move |_, asked| {
        if *asked == part_at(1) {
            #[cfg(windows)]
            fs::File::open(&unfinished).unwrap_err();
            #[cfg(unix)]
            assert_eq!(
                std::os::unix::fs::MetadataExt::mode(&fs::metadata(&unfinished).unwrap()) & 0o777,
                0o600
            );
        }
        None
    });
    assert_eq!(app.run(), Ok(()));
}

#[test]
fn an_unfinished_file_of_another_run_stays_as_it_is() {
    let folder = Folder::new();
    let other = folder.0.join("draftyak-unfinished-1.part");
    fs::write(&other, "another").unwrap();
    let app = App::new(bytes(), Ok(folder.target()));
    assert_eq!(app.run(), Ok(()));
    assert_eq!(folder.names(), [NAME, "draftyak-unfinished-1.part"]);
    assert_eq!(fs::read_to_string(other).unwrap(), "another");
    assert!(fs::read(folder.target()).unwrap() == app.bytes);
}

#[cfg(windows)]
#[test]
fn a_scanner_that_reads_the_unfinished_file_for_a_moment_does_not_keep_it() {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt, thread};

    fn held(from: &Path, _: &Path) -> io::Result<()> {
        let scanner = OpenOptions::new().read(true).share_mode(0).open(from)?;
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            drop(scanner);
        });
        Err(ErrorKind::PermissionDenied.into())
    }
    let folder = Folder::new();
    let mut app = App::new(bytes(), Ok(folder.target()));
    app.place = held;
    assert_eq!(app.run(), Err(Refusal::NotWritable));
    assert_nothing(&app, &folder);
}

#[test]
fn every_name_gets_the_ending_of_a_backup_unless_it_has_it() {
    let folder = Folder::new();
    for name in ["DraftYak 31.12.2026", "mine", "other.DYB", "whole.dyb"] {
        let app = App::new(bytes(), Ok(folder.0.join(name)));
        app.run().unwrap();
    }
    let names = [
        "DraftYak 31.12.2026.dyb",
        "mine.dyb",
        "other.DYB",
        "whole.dyb",
    ];
    assert_eq!(folder.names(), names);
}

#[test]
fn a_revoked_device_an_expired_file_and_a_changed_hub_leave_nothing_behind() {
    for (code, refusal) in [
        ("FORBIDDEN", Refusal::Forbidden),
        ("HUB_NOT_PAIRED", Refusal::Forbidden),
        ("HUB_TRUST_CHANGED", Refusal::Forbidden),
        ("NOT_FOUND", Refusal::Gone),
        ("STALE", Refusal::Damaged),
        ("HUB_ANSWER_INVALID", Refusal::Damaged),
    ] {
        for number in [0, 2] {
            let folder = Folder::new();
            let app = App::new(bytes(), Ok(folder.target()))
                .faulty(move |_, asked| (*asked == part_at(number)).then_some(Err(code)));
            assert_eq!(app.run(), Err(refusal), "{code}");
            assert_nothing(&app, &folder);
            assert!(app.pauses.borrow().is_empty(), "nothing to wait for");
        }
    }
}

#[test]
fn a_hub_that_can_not_make_the_backup_says_so_before_the_dialog() {
    let folder = Folder::new();
    let app = App::new(bytes(), Ok(folder.target())).faulty(|app, _| {
        let asked = app.asked.borrow().len();
        (asked > 3).then_some(Err("NOT_FOUND"))
    });
    app.preparing.set(u32::MAX);
    assert_eq!(app.run(), Err(Refusal::NotMade));
    assert!(app.offered.borrow().is_empty());
    assert_nothing(&app, &folder);

    // One that never gets ready ends as well.
    let app = App::new(bytes(), Ok(folder.target()));
    app.preparing.set(u32::MAX);
    assert_eq!(app.run(), Err(Refusal::NotMade));
    let waited: Duration = app.pauses.borrow().iter().sum();
    assert_eq!(waited, HOUR);
}

#[test]
fn a_part_whose_answer_is_lost_is_asked_for_again() {
    let folder = Folder::new();
    let app = App::new(bytes(), Ok(folder.target())).faulty(|app, asked| {
        let times = app
            .asked
            .borrow()
            .iter()
            .filter(|each| *each == asked)
            .count();
        // The hub did its part each time: only the answer didn't arrive.
        (*asked == part_at(1) && times < 4).then(|| {
            let _ = app.part(BACKUP_PART_BYTES);
            Err("HUB_UNANSWERED")
        })
    });
    assert_eq!(app.run(), Ok(()));
    assert!(fs::read(folder.target()).unwrap() == app.bytes);
    let asked = app.asked.borrow();
    assert_eq!(
        asked[1..6],
        [part_at(0), part_at(1), part_at(1), part_at(1), part_at(1)]
    );
    assert_eq!(*app.pauses.borrow(), [1, 2, 4].map(Duration::from_secs));
    let silent = |silent| Step::Saving {
        percent: 49,
        silent,
    };
    let steps = app.steps.borrow();
    assert_eq!(steps[3..5], [silent(false), silent(true)]);
    assert!(steps[5..].contains(&silent(false)), "it goes on");
}

#[test]
fn a_hub_that_never_answers_again_ends_the_backup_after_an_hour() {
    let folder = Folder::new();
    let app = App::new(bytes(), Ok(folder.target()))
        .faulty(|_, asked| (*asked == part_at(1)).then_some(Err("HUB_UNREACHABLE")));
    assert_eq!(app.run(), Err(Refusal::Silent));
    let waited: Duration = app.pauses.borrow().iter().sum();
    assert!(waited >= HOUR && waited < HOUR + Duration::from_secs(16));
    assert_nothing(&app, &folder);
}

#[test]
fn a_changed_part_is_never_saved() {
    let changes: [fn(&mut Value); 5] = [
        // Of the right length, so that only the hash of the whole file shows it.
        |part| part["data"] = base64url_encode(&vec![0; BACKUP_PART_BYTES as usize]).into(),
        |part| part["data"] = base64url_encode(&[0; 5]).into(),
        |part| part["data"] = "no base64url!".into(),
        |part| part["offset"] = 0.into(),
        |part| part["id"] = DEVICE.into(),
    ];
    for (number, change) in changes.into_iter().enumerate() {
        let folder = Folder::new();
        let app = App::new(bytes(), Ok(folder.target())).faulty(move |app, asked| {
            (*asked == part_at(1)).then(|| {
                let mut part = app.part(BACKUP_PART_BYTES)?;
                change(&mut part);
                Ok(part)
            })
        });
        assert_eq!(app.run(), Err(Refusal::Damaged), "change {number}");
        assert_nothing(&app, &folder);
    }
}

#[test]
fn a_file_of_another_operation_or_device_is_refused() {
    for member in ["id", "device"] {
        let folder = Folder::new();
        let app = App::new(bytes(), Ok(folder.target())).faulty(move |app, asked| {
            (*asked == Asked::File).then(|| {
                let mut file = app.file();
                file[member] = "01ARZ3NDEKTSV4RRFFQ69G5FAX".into();
                Ok(file)
            })
        });
        assert_eq!(app.run(), Err(Refusal::Damaged), "{member}");
        assert_nothing(&app, &folder);
    }
}

#[test]
fn calling_it_off_at_any_step_leaves_nothing_behind() {
    let folder = Folder::new();
    let whole = App::new(bytes(), Ok(folder.target()));
    whole.run().unwrap();
    fs::remove_file(folder.target()).unwrap();
    let before_saved = whole.steps.borrow().len() - 1;
    for steps in 1..=before_saved {
        let app = App::new(bytes(), Ok(folder.target()));
        app.stop_after.set(steps);
        assert_eq!(app.run(), Err(Refusal::Stopped), "after {steps} steps");
        assert_nothing(&app, &folder);
    }
    // While it waits for another place, and while the hub is silent.
    let app = App::new(bytes(), Err(Refusal::NoPlace));
    app.stop_after.set(3);
    assert_eq!(app.run(), Err(Refusal::Stopped));
    assert_eq!(app.waited.borrow().len(), 1);
    let app = App::new(bytes(), Ok(folder.target())).faulty(|_, _| Some(Err("HUB_TIMED_OUT")));
    app.stop_after.set(2);
    assert_eq!(app.run(), Err(Refusal::Stopped));
    assert_eq!(app.asked.borrow().len(), 1);
}

#[test]
fn a_lost_answer_to_the_last_request_changes_nothing() {
    for code in ["HUB_UNANSWERED", "NOT_FOUND", "FORBIDDEN"] {
        let folder = Folder::new();
        let app = App::new(bytes(), Ok(folder.target()))
            .faulty(move |app, asked| (*asked == Asked::Part(app.length())).then_some(Err(code)));
        assert_eq!(app.run(), Ok(()), "{code}");
        assert_eq!(folder.names(), [NAME]);
        assert_eq!(app.steps.borrow().last(), Some(&Step::Saved));
    }
}

#[cfg(unix)]
#[test]
fn only_its_owner_can_read_a_backup() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

    let folder = Folder::new();
    let app = App::new(bytes(), Ok(folder.target()));
    app.run().unwrap();
    let saved = fs::symlink_metadata(folder.target()).unwrap();
    assert_eq!(saved.permissions().mode() & 0o777, 0o600);
    assert_eq!(saved.nlink(), 1);

    // A link has the name, wherever it leads.
    let link = folder.0.join("link.dyb");
    symlink(folder.0.join("nowhere"), &link).unwrap();
    let app = App::new(bytes(), Ok(link));
    app.run().unwrap_err();
    assert!(
        app.steps
            .borrow()
            .contains(&Step::Waiting(Refusal::NameTaken))
    );
    assert!(!folder.names().contains(&"nowhere".to_owned()));
}

#[test]
fn the_last_backup_is_remembered_for_its_own_hub() {
    let folder = Folder::new();
    let (hub, other) = ("a".repeat(64), "b".repeat(64));
    assert_eq!(record::last(&folder.0, &hub), None);
    record::note(&folder.0, &hub, 1_766_961_234_567).unwrap();
    record::note(&folder.0, &hub, 1_766_961_234_999).unwrap();
    assert_eq!(record::last(&folder.0, &hub), Some(1_766_961_234_999));
    assert_eq!(record::last(&folder.0, &other), None);
    assert_eq!(folder.names(), ["last-backup.json"]);
    for damaged in [
        String::new(),
        "[]".to_owned(),
        format!(r#"{{"v":2,"hub":"{hub}","at":5}}"#),
        format!(r#"{{"v":1,"hub":"{hub}","at":0}}"#),
        format!(r#"{{"v":1,"hub":"{hub}","at":5,"place":"x"}}"#),
    ] {
        fs::write(folder.0.join("last-backup.json"), &damaged).unwrap();
        assert_eq!(record::last(&folder.0, &hub), None, "{damaged}");
    }
}

#[test]
fn the_offered_name_has_the_day_and_the_time_and_fits_every_system() {
    let now: jiff::Zoned = "2026-12-28T16:41:07-06:00[America/Chicago]"
        .parse()
        .unwrap();
    assert_eq!(suggested_name(&now), NAME);
    let refused = |letter: char| r#"<>:"/\|?*"#.contains(letter) || letter.is_control();
    assert!(!NAME.contains(refused));
}

#[test]
fn each_reason_has_a_code_of_its_own() {
    let all = [
        Refusal::Stopped,
        Refusal::NoPlace,
        Refusal::NoDialog,
        Refusal::NameTaken,
        Refusal::NoSpace,
        Refusal::NotWritable,
        Refusal::NotMade,
        Refusal::Gone,
        Refusal::Forbidden,
        Refusal::Damaged,
        Refusal::Silent,
    ];
    let mut codes: Vec<_> = all.iter().map(|refusal| refusal.code()).collect();
    codes.sort_unstable();
    codes.dedup();
    assert_eq!(codes.len(), all.len());
    assert!(codes.iter().all(|code| code.starts_with("BACKUP_")));
}
