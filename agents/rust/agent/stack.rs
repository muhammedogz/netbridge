//! The lines of the app that led to a call. Taking a backtrace is cheap, but
//! finding the names and lines for it isn't. So a call only takes one, and the
//! thread that writes to the collector does the rest.
//!
//! std has one lock for both. The thread of a call must not wait long for it, so
//! it takes no backtrace while many lines are looked up, and none for a stack that
//! was there before. A forked process must not get that lock taken, see `forks`.

use super::{link, quiet};
use std::backtrace::{Backtrace, BacktraceStatus};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, TryLockError};
use std::time::{Duration, Instant};

const MAX_LINES: usize = 5;

/// Crates that send what others ask them to, and those that run futures.
const CLIENTS: &[&str] = &[
    "hyper", "hyper-util", "hyper-tls", "hyper-rustls", "reqwest", "reqwest-middleware", "reqwest-retry", "tonic", "tonic-prost", "tower",
    "tower-http", "tower-service", "tokio", "tokio-util", "tokio-stream", "futures-util", "futures-executor", "futures-core", "async-stream",
    "async-trait", "ureq", "ureq-proto", "h2", "http", "http-body", "http-body-util", "tracing", "pin-project", "pin-project-lite",
];

/// Without new stacks for that long, lines are looked up. That reads the debug info of the
/// crates in a stack, and what there is of it at first: a tenth of a second for a large program.
const GAP: Duration = Duration::from_millis(100);
/// How long a call waits while lines are looked up. Past it, it goes without. That takes a few milliseconds,
/// or a tenth of a second the first time, and only a call from a new place waits at all.
const PATIENCE: Duration = Duration::from_millis(200);
/// How long a call can be in want of its lines before that happens anyway.
const LONGEST: Duration = Duration::from_secs(1);
/// How long a process that ends waits until the debug info is read. Its calls have to go out in the time that is left, see link::close().
const PATIENCE_AT_THE_END: Duration = Duration::from_millis(1500);
/// How long a fork waits until the lines of one stack are found: seconds at most, the first time on a machine that has
/// much to do. A child that was forked in the middle of it has std's lock for backtraces taken for good, and hangs as
/// soon as it takes one, or panics. That is worse than a fork that is late.
const PATIENCE_OF_A_FORK: Duration = Duration::from_secs(30);
/// Finding the lines takes a while. An app that has more calls to find them for goes without.
const MAX_TAKEN: u64 = 100;
const MAX_KNOWN: usize = 1000;

#[derive(Clone)]
pub struct Stack(Arc<Inner>);

struct Inner {
    taken: Mutex<Option<Taken>>,
    at: Instant,
    lines: OnceLock<Vec<Line>>,
}

/// A backtrace whose lines are still to be found.
struct Taken(Backtrace);

static TAKEN: AtomicU64 = AtomicU64::new(0);

impl Drop for Taken {
    fn drop(&mut self) {
        TAKEN.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub file: String,
    pub line: u32,
    pub name: String,
}

/// The stacks there were, by the addresses in them.
static KNOWN: Mutex<BTreeMap<Vec<usize>, Stack>> = Mutex::new(BTreeMap::new());

fn with_known<T>(use_it: impl FnOnce(&mut BTreeMap<Vec<usize>, Stack>) -> T) -> Option<T> {
    // In a forked process it may be taken for good.
    for _ in 0..100 {
        match KNOWN.try_lock() {
            Ok(mut known) => return Some(use_it(&mut known)),
            Err(TryLockError::Poisoned(known)) => return Some(use_it(&mut known.into_inner())),
            Err(TryLockError::WouldBlock) => std::thread::yield_now(),
        }
    }
    None
}

pub fn capture() -> Option<Stack> {
    let addresses = unwind::addresses();
    if let Some(stack) = with_known(|known| known.get(&addresses).cloned()).flatten() {
        return Some(stack);
    }
    if TAKEN.load(Ordering::Relaxed) >= MAX_TAKEN {
        with_known(BTreeMap::clear); // some may be of calls that were never made
        if TAKEN.load(Ordering::Relaxed) >= MAX_TAKEN {
            return None;
        }
    }
    forks::watch();
    let trace = {
        let _turn = Turn::to_take()?;
        LAST.store(link::clock() as u64, Ordering::Relaxed);
        Backtrace::force_capture()
    };
    if trace.status() != BacktraceStatus::Captured {
        return None;
    }
    TAKEN.fetch_add(1, Ordering::Relaxed);
    let stack = Stack(Arc::new(Inner { taken: Mutex::new(Some(Taken(trace))), at: Instant::now(), lines: OnceLock::new() }));
    if !addresses.is_empty() {
        with_known(|known| {
            if known.len() >= MAX_KNOWN {
                known.clear();
            }
            known.insert(addresses, stack.clone());
        });
    }
    Some(stack)
}

/// When the last backtrace was taken, see link::clock().
static LAST: AtomicU64 = AtomicU64::new(0);

impl Stack {
    /// Only for the thread that writes: this may take a while.
    pub fn lines(&self) -> Vec<Line> {
        if let Some(lines) = self.0.lines.get() {
            return lines.clone();
        }
        // The first time takes seconds if the machine has much to do, or if the program was just built and is still
        // to be read from the disk. The calls of a process that ends by then are to go out all the same.
        start_with(Some(self.clone()));
        if !is_warm() {
            return Vec::new();
        }
        self.look_up()
    }

    fn look_up(&self) -> Vec<Line> {
        if let Some(lines) = self.0.lines.get() {
            return lines.clone();
        }
        // The calls of an app often come one after the other.
        while self.0.at.elapsed() < LONGEST {
            let since = Duration::from_millis((link::clock() as u64).saturating_sub(LAST.load(Ordering::Relaxed)));
            if since >= GAP || link::rest(GAP - since) {
                break;
            }
        }
        // A fork has to wait for this turn, so the child has either the backtrace or the lines.
        let Some(_turn) = Turn::to_look_up() else { return Vec::new() };
        let Some(taken) = self.0.taken.try_lock().ok().and_then(|mut taken| taken.take()) else { return Vec::new() };
        // Only in this form it has whole paths.
        let lines = app_lines(&format!("{:#}", taken.0));
        let _ = self.0.lines.set(lines.clone());
        lines
    }
}

const COLD: u8 = 0;
const WARMING_UP: u8 = 1;
const WARM: u8 = 2;
/// Whether the debug info was read, which the first lines take.
static WARMTH: AtomicU8 = AtomicU8::new(COLD);

/// Reads the debug info before there is a call. A server has the time for that when it starts.
pub fn warm_up() {
    start_with(None);
}

/// Looks up the first lines, of this stack or of any, in a thread of its own.
fn start_with(stack: Option<Stack>) {
    if WARMTH.compare_exchange(COLD, WARMING_UP, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    let started = link::start_thread(|| {
        quiet("warm_up", (), || {
            if let Some(stack) = stack.or_else(capture) {
                stack.look_up();
            }
        });
        WARMTH.store(WARM, Ordering::Release);
    });
    if started.is_none() {
        WARMTH.store(WARM, Ordering::Release);
    }
}

/// Waits for that, unless the process ends.
fn is_warm() -> bool {
    static IS_TOO_LATE: AtomicBool = AtomicBool::new(false);
    let mut closing: Option<Instant> = None;
    while WARMTH.load(Ordering::Acquire) != WARM {
        if closing.is_none() && link::is_closing() {
            closing = Some(Instant::now());
        }
        if closing.map_or(false, |since| since.elapsed() > PATIENCE_AT_THE_END) {
            IS_TOO_LATE.store(true, Ordering::Relaxed);
        }
        if IS_TOO_LATE.load(Ordering::Relaxed) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    true
}

/// Whose turn it is with the lock of std: how many take a backtrace, or -1 for who looks up lines, or forks.
static TURN: AtomicI32 = AtomicI32::new(0);

struct Turn(i32);

impl Turn {
    fn to_take() -> Option<Turn> {
        let since = Instant::now();
        while TURN.fetch_update(Ordering::AcqRel, Ordering::Acquire, |now| (now >= 0).then_some(now + 1)).is_err() {
            if since.elapsed() > PATIENCE {
                return None;
            }
            std::thread::sleep(Duration::from_micros(200));
        }
        Some(Turn(1))
    }

    fn to_look_up() -> Option<Turn> {
        Turn::alone(LONGEST)
    }

    /// Nobody else takes a backtrace or looks up lines in the meantime.
    fn alone(patience: Duration) -> Option<Turn> {
        let since = Instant::now();
        while TURN.compare_exchange(0, -1, Ordering::AcqRel, Ordering::Acquire).is_err() {
            if since.elapsed() > patience {
                return None;
            }
            std::thread::sleep(Duration::from_micros(200));
        }
        Some(Turn(-1))
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        TURN.fetch_sub(self.0, Ordering::AcqRel);
    }
}

/// A forked process has the locks of its parent, but not the threads that would
/// give them back. So a fork waits until the lines of one stack are found.
#[cfg(unix)]
mod forks {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        static HAS_TURN: Cell<bool> = const { Cell::new(false) };
    }

    extern "C" {
        fn pthread_atfork(before: extern "C" fn(), parent: extern "C" fn(), child: extern "C" fn()) -> i32;
    }

    pub fn watch() {
        static IS_WATCHED: AtomicBool = AtomicBool::new(false);
        if !IS_WATCHED.swap(true, Ordering::AcqRel) {
            // Safety: a function of C that takes three like ours.
            unsafe { pthread_atfork(before, after, in_child) };
        }
    }

    extern "C" fn before() {
        if let Some(turn) = Turn::alone(PATIENCE_OF_A_FORK) {
            std::mem::forget(turn);
            let _ = HAS_TURN.try_with(|has| has.set(true));
        }
    }

    extern "C" fn after() {
        if HAS_TURN.try_with(|has| has.replace(false)).unwrap_or(false) {
            drop(Turn(-1));
        }
    }

    extern "C" fn in_child() {
        after();
        // The thread that was at it is not in here.
        let _ = WARMTH.compare_exchange(WARMING_UP, WARM, Ordering::AcqRel, Ordering::Acquire);
    }
}

#[cfg(not(unix))]
mod forks {
    pub fn watch() {}
}

/// The addresses in the stack of this thread, from the unwinder that std has. That takes no lock of std.
// 32-bit ARM has no function for the address of a frame.
#[cfg(all(unix, not(target_arch = "arm")))]
mod unwind {
    use std::ffi::c_void;

    const MAX: usize = 500;

    extern "C" {
        fn _Unwind_Backtrace(each: extern "C" fn(*mut c_void, *mut c_void) -> i32, all: *mut c_void) -> i32;
        fn _Unwind_GetIP(frame: *mut c_void) -> usize;
    }

    extern "C" fn each(frame: *mut c_void, all: *mut c_void) -> i32 {
        // Safety: it is what addresses() gives to the unwinder.
        let all = unsafe { &mut *(all as *mut Vec<usize>) };
        if all.len() >= MAX {
            return 5; // the end of the stack
        }
        // Safety: the frame is from the unwinder.
        all.push(unsafe { _Unwind_GetIP(frame) });
        0
    }

    pub fn addresses() -> Vec<usize> {
        let mut all: Vec<usize> = Vec::with_capacity(128);
        // Safety: it only calls each(), and only until it returns.
        unsafe { _Unwind_Backtrace(each, &mut all as *mut Vec<usize> as *mut c_void) };
        all
    }
}

#[cfg(not(all(unix, not(target_arch = "arm"))))]
mod unwind {
    /// None: each stack is a new one.
    pub fn addresses() -> Vec<usize> {
        Vec::new()
    }
}

enum Kind {
    App,
    Package,
    Other,
}

fn kind_of(file: &str) -> Kind {
    let path = file.replace('\\', "/");
    if path.starts_with("/rustc/") || path.starts_with("/netbridge/") || path.contains("/lib/rustlib/") {
        return Kind::Other;
    }
    for folder in ["/registry/src/", "/git/checkouts/", "/vendor/"] {
        if let Some((_, rest)) = path.split_once(folder) {
            // Only the registry has a folder for its own name in front.
            let package = rest.split('/').nth(if folder == "/registry/src/" { 1 } else { 0 }).unwrap_or("");
            let name = match package.rsplit_once('-') {
                Some((name, version)) if version.starts_with(|c: char| c.is_ascii_digit()) => name,
                _ => package,
            };
            return if CLIENTS.contains(&name) { Kind::Other } else { Kind::Package };
        }
    }
    Kind::App
}

/// `shop::api::Orders::find` for `<shop::api::Orders>::find::<u8>::{closure#0}`: only the last part of it.
fn short_name(symbol: &str) -> String {
    let mut parts: Vec<String> = vec![String::new()];
    let mut depth = 0i32;
    let mut chars = symbol.chars().peekable();
    let mut last = ' ';
    while let Some(c) = chars.next() {
        match c {
            '<' => depth += 1,
            '>' if last != '-' => depth -= 1,
            ':' if depth == 0 && chars.peek() == Some(&':') => {
                chars.next();
                parts.push(String::new());
            }
            c if depth == 0 => {
                if let Some(part) = parts.last_mut() {
                    part.push(c);
                }
            }
            _ => {}
        }
        last = c;
    }
    let is_hash = |part: &str| part.len() == 17 && part.starts_with('h') && part.chars().skip(1).all(|c| c.is_ascii_hexdigit());
    parts.into_iter().rev().find(|part| !part.is_empty() && !part.starts_with('{') && !is_hash(part)).unwrap_or_default()
}

/// Reads what a backtrace prints: a line with the name, and one with `at file:line:column`.
fn app_lines(trace: &str) -> Vec<Line> {
    let mut own: Vec<Line> = Vec::new();
    let mut guest = None;
    let mut symbol = "";
    for text in trace.lines() {
        let text = text.trim();
        let place = match text.strip_prefix("at ") {
            Some(place) => place,
            None => {
                symbol = match text.split_once(" - ") {
                    Some((number, name)) if number.contains("0x") => name,
                    _ => text,
                };
                // What is below ran the task, and didn't start it.
                if symbol.contains("tokio::runtime::task::") && !(own.is_empty() && guest.is_none()) {
                    break;
                }
                continue;
            }
        };
        let mut parts = place.rsplitn(3, ':');
        let (_, line, file) = (parts.next(), parts.next().and_then(|n| n.parse().ok()), parts.next());
        let (Some(line), Some(file)) = (line, file) else { continue };
        let kind = kind_of(file);
        if matches!(kind, Kind::Other) || (matches!(kind, Kind::Package) && guest.is_some()) {
            continue;
        }
        let found = Line { file: file.to_string(), line, name: short_name(symbol) };
        match kind {
            // An async function and the closure within are both at that line.
            Kind::App if own.last().map_or(true, |last| (&last.file, last.line) != (&found.file, found.line)) => own.push(found),
            Kind::Package => guest = Some(found),
            _ => {}
        }
        if own.len() == MAX_LINES {
            break;
        }
    }
    if own.is_empty() {
        own.extend(guest);
    }
    own
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(short_name("app1::hello::{{closure}}::h0123456789abcdef"), "hello");
        assert_eq!(short_name("<app::Shop as core::ops::Fn<(u8,)>>::call::{closure#0}::{closure#1}"), "call");
        assert_eq!(short_name("app::get::<fn() -> u8>"), "get");
        assert_eq!(short_name(""), "");
    }

    #[test]
    fn lines() {
        let trace = "   0:     0x1 - netbridge_agent::stack::capture\n        at /netbridge/stack.rs:3:1\n\
           1:     0x2 - reqwest::get::{{closure}}\n     at /home/a/.cargo/registry/src/index-1/reqwest-0.12.28/src/lib.rs:9:2\n\
           2:     0x3 - app::hello::{{closure}}\n     at /srv/app/src/main.rs:6:58\n\
                  app::other\n     at /srv/app/src/main.rs:16:58\n\
           3:     0x4 - tokio::runtime::task::core::poll\n     at /home/a/.cargo/registry/src/index-1/tokio-1.2.3/src/a.rs:1:1\n\
           4:     0x5 - app::main\n     at /srv/app/src/main.rs:60:1\n";
        let line = |line, name: &str| Line { file: "/srv/app/src/main.rs".into(), line, name: name.into() };
        assert_eq!(app_lines(trace), vec![line(6, "hello"), line(16, "other")]);
        let guest = "1: 0x2 - octocrab::go\n at /home/a/.cargo/registry/src/index-1/octocrab-0.4.1/src/lib.rs:9:2\n";
        assert_eq!(app_lines(guest).len(), 1);
    }
}
