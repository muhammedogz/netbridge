//! The connection to the collector: one POST to /ingest that stays open, with a
//! line of JSON for each message. The answer to it is the list of mock rules,
//! and again that list whenever it changes.
//!
//! A thread writes the messages and another one reads the rules, so the app
//! never waits for a socket. It waits for the collector twice at most, and not
//! for long: with the first call, as there may be a mock rule for it, and when
//! the process ends.

use super::json::{self, Message};
use super::mock::Rule;
use super::quiet;
use super::stack;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant, SystemTime};

pub struct Config {
    pub port: u16,
    pub token: String,
    pub body_limit: usize,
}

/// How long connecting may take.
const PATIENCE: Duration = Duration::from_millis(300);
/// How long a call waits for the first list of rules, and the end of the process for all to be told.
const LONG_PATIENCE: Duration = Duration::from_secs(2);
/// Until the next try, once the collector is gone. Twice as long after each that failed.
const RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(60);
/// Bytes that may wait for a slow collector. Past it messages go without their
/// bodies, past twice that not at all: a tool for debugging must never be the
/// reason why the app runs out of memory.
const MAX_UNSENT: usize = 32 * 1024 * 1024;

/// The settings. None in a process that netbridge has nothing to do with.
pub fn config() -> Option<&'static Config> {
    static CONFIG: OnceLock<Option<Config>> = OnceLock::new();
    CONFIG.get_or_init(|| quiet("config", None, read_config)).as_ref()
}

fn read_config() -> Option<Config> {
    let port = std::env::var("NETBRIDGE_PORT").ok()?.parse().ok().filter(|port| *port != 0)?;
    // What cargo itself runs to build the app may download things. Those aren't calls of the app.
    let program = std::env::current_exe().ok().and_then(|path| Some(path.file_stem()?.to_string_lossy().into_owned())).unwrap_or_default();
    if program.starts_with("build-script-") || program.starts_with("build_script_") || matches!(&*program, "rustc" | "rustdoc" | "clippy-driver") {
        return None;
    }
    let body_limit = std::env::var("NETBRIDGE_BODY_LIMIT").ok().and_then(|limit| limit.parse().ok()).unwrap_or(256 * 1024);
    Some(Config { port, token: std::env::var("NETBRIDGE_TOKEN").unwrap_or_default(), body_limit })
}

pub fn is_active() -> bool {
    config().is_some()
}

/// Whether that is netbridge itself. An app may read the list of its calls, or change the mock rules.
pub fn is_own(url: &str) -> bool {
    let Some(config) = config() else { return false };
    ["http://127.0.0.1:", "http://localhost:"].iter().any(|start| {
        url.strip_prefix(start).and_then(|rest| rest.strip_prefix(&*config.port.to_string())).map_or(false, |rest| !rest.starts_with(|c: char| c.is_ascii_digit()))
    })
}

/// Milliseconds since 1970. The time never jumps, as that of the system does whenever it is set.
pub fn clock() -> f64 {
    static START: OnceLock<(f64, Instant)> = OnceLock::new();
    let (today, start) = START.get_or_init(|| {
        let today = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
        (today.as_secs_f64() * 1000.0, Instant::now())
    });
    today + start.elapsed().as_secs_f64() * 1000.0
}

type Line = Box<dyn FnOnce() -> String + Send>;

#[derive(PartialEq, Clone, Copy)]
enum Phase {
    /// There is no connection, or none any more.
    Idle,
    /// The first list of rules hasn't come yet.
    Waiting,
    Known,
}

struct State {
    phase: Phase,
    /// Messages, and about how much memory each takes. They are put into words when they are written.
    queue: VecDeque<(usize, Line)>,
    waiting: usize,
    rules: Arc<Vec<Rule>>,
    /// The app doesn't wait for the collector any longer than until then.
    wait_until: Instant,
    /// Calls that wait for the rules.
    wakers: Vec<Waker>,
    retry: Duration,
    retry_at: Option<Instant>,
    /// Which connection it is: the thread that read from an earlier one has no say any more.
    connection: u64,
    /// The collector closed the connection.
    is_cut_off: bool,
    is_running: bool,
    is_closing: bool,
    is_done: bool,
}

pub struct Link {
    pid: u32,
    config: &'static Config,
    state: Mutex<State>,
    changed: Condvar,
}

static LINK: AtomicPtr<Link> = AtomicPtr::new(std::ptr::null_mut());

fn existing() -> Option<&'static Link> {
    // Safety: what is put in there is never freed.
    let link = unsafe { LINK.load(Ordering::Acquire).as_ref() }?;
    // One that was forked has the memory of its parent, but not the threads. Its lock may be taken for good.
    (link.pid == std::process::id()).then_some(link)
}

fn link() -> Option<&'static Link> {
    if let Some(link) = existing() {
        return Some(link);
    }
    let config = config()?;
    let before = LINK.load(Ordering::Acquire);
    let new = Box::into_raw(Box::new(Link {
        pid: std::process::id(),
        config,
        state: Mutex::new(State {
            phase: Phase::Idle,
            queue: VecDeque::new(),
            waiting: 0,
            rules: Arc::new(Vec::new()),
            wait_until: Instant::now(),
            wakers: Vec::new(),
            retry: RETRY,
            retry_at: None,
            connection: 0,
            is_cut_off: false,
            is_running: false,
            is_closing: false,
            is_done: false,
        }),
        changed: Condvar::new(),
    }));
    if LINK.compare_exchange(before, new, Ordering::AcqRel, Ordering::Acquire).is_err() {
        // Safety: nobody else has seen it.
        drop(unsafe { Box::from_raw(new) });
        return existing();
    }
    if before.is_null() {
        extern "C" {
            fn atexit(function: extern "C" fn()) -> i32;
        }
        // Safety: a function of C that takes one like ours. A forked process has it from its parent.
        unsafe { atexit(at_exit) };
    }
    existing()
}

extern "C" fn at_exit() {
    quiet("close", (), || {
        if let Some(link) = existing() {
            link.close();
        }
    });
}

impl Link {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// See to it that there is a connection, or will be soon.
    fn connect(&'static self, state: &mut State) {
        if state.phase != Phase::Idle || state.is_done || state.retry_at.map_or(false, |at| Instant::now() < at) {
            return;
        }
        if !state.is_running {
            if start_thread(move || self.write()).is_none() {
                return;
            }
            state.is_running = true;
        }
        state.phase = Phase::Waiting;
        state.wait_until = Instant::now() + LONG_PATIENCE;
        self.changed.notify_all();
    }

    fn disconnected(&self, mut state: MutexGuard<'_, State>) {
        state.rules = Arc::new(Vec::new()); // nobody is there who could answer for them
        if state.phase == Phase::Known {
            state.retry = RETRY;
        }
        state.retry_at = Some(Instant::now() + state.retry);
        state.retry = (state.retry * 2).min(MAX_RETRY);
        state.phase = Phase::Idle;
        state.queue.clear();
        state.waiting = 0;
        self.wake(state);
    }

    /// Without the lock, as that may run code of the app.
    fn wake(&self, mut state: MutexGuard<'_, State>) {
        let wakers = std::mem::take(&mut state.wakers);
        self.changed.notify_all();
        drop(state);
        for waker in wakers {
            waker.wake();
        }
    }

    fn close(&self) {
        let mut state = self.lock();
        if !state.is_running {
            return;
        }
        state.is_closing = true;
        self.changed.notify_all();
        let until = Instant::now() + LONG_PATIENCE;
        while !state.is_done {
            let Some(left) = until.checked_duration_since(Instant::now()) else { return };
            state = match self.changed.wait_timeout(state, left) {
                Ok((state, _)) => state,
                Err(_) => return,
            };
        }
    }

    // The thread that writes

    fn write(&'static self) {
        loop {
            let is_over = quiet("write", false, || self.write_all());
            let mut state = self.lock();
            if state.phase != Phase::Idle {
                self.disconnected(state);
                state = self.lock();
            }
            if is_over || state.is_closing {
                state.is_done = true;
                self.changed.notify_all();
                return;
            }
        }
    }

    /// Uses one connection until that is gone. Returns true at the end of the process.
    fn write_all(&'static self) -> bool {
        let mut state = self.lock();
        while state.phase == Phase::Idle {
            if state.is_closing {
                return true;
            }
            state = self.wait(state);
        }
        state.connection += 1;
        state.is_cut_off = false;
        let number = state.connection;
        drop(state);
        let Some(mut stream) = self.open(number) else { return false };
        let ours = stream.local_addr().ok();
        let is_over = self.write_to(&mut stream, ours);
        // Programs that go on in the background may close all files. What the app
        // opens next gets the number of ours: that one is not to be closed.
        if stream.local_addr().ok() == ours {
            let _ = stream.shutdown(Shutdown::Both);
        } else {
            std::mem::forget(stream);
        }
        is_over
    }

    fn wait<'a>(&self, state: MutexGuard<'a, State>) -> MutexGuard<'a, State> {
        self.changed.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn open(&'static self, number: u64) -> Option<TcpStream> {
        let mut stream = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], self.config.port)), PATIENCE).ok()?;
        let _ = stream.set_nodelay(true);
        let head = [
            "POST /ingest HTTP/1.1",
            &format!("host: 127.0.0.1:{}", self.config.port),
            "content-type: application/x-ndjson",
            &format!("x-netbridge-token: {}", self.config.token),
            // This request lasts as long as the process does.
            "x-netbridge-live: 1",
            "x-netbridge-agent: rust",
            "transfer-encoding: chunked",
            // Once it has taken in the last of it, the collector is to close the connection: close() waits for that.
            "connection: close",
            "\r\n",
        ];
        stream.write_all(head.join("\r\n").as_bytes()).ok()?;
        let reader = stream.try_clone().ok()?;
        start_thread(move || {
            quiet("read", (), || self.read(reader, number));
            let mut state = self.lock();
            if state.connection == number {
                state.is_cut_off = true;
                state.rules = Arc::new(Vec::new());
                self.changed.notify_all();
            }
        })?;
        Some(stream)
    }

    fn write_to(&'static self, stream: &mut TcpStream, ours: Option<SocketAddr>) -> bool {
        loop {
            let mut state = self.lock();
            // Only the collector sends a list of rules, and nobody else is told anything.
            while !state.is_cut_off && (state.phase == Phase::Waiting || (state.queue.is_empty() && !state.is_closing)) {
                let left = state.wait_until.saturating_duration_since(Instant::now());
                if state.phase == Phase::Waiting && !left.is_zero() {
                    state = match self.changed.wait_timeout(state, left) {
                        Ok((state, _)) => state,
                        Err(poisoned) => poisoned.into_inner().0,
                    };
                } else {
                    if state.phase == Phase::Waiting {
                        self.wake(state); // the calls have waited long enough
                        state = self.lock();
                        if state.phase != Phase::Waiting || state.is_cut_off {
                            continue;
                        }
                    }
                    state = self.wait(state);
                }
            }
            if state.is_cut_off {
                return false;
            }
            let is_last = state.queue.is_empty();
            let mut lines = Vec::new();
            let mut size = 0;
            while size < 256 * 1024 {
                let Some((cost, line)) = state.queue.pop_front() else { break };
                size += cost;
                lines.push(line);
            }
            drop(state);

            let mut out = Vec::new();
            for line in lines {
                let text = quiet("line", String::new(), line);
                if !text.is_empty() {
                    out.extend_from_slice(format!("{:x}\r\n{}\n\r\n", text.len() + 1, text).as_bytes());
                }
            }
            if is_last {
                out.extend_from_slice(b"0\r\n\r\n");
            }
            if stream.local_addr().ok() != ours || stream.write_all(&out).is_err() {
                return false;
            }
            let mut state = self.lock();
            state.waiting = state.waiting.saturating_sub(size);
            if state.queue.is_empty() && !state.is_closing {
                drop(state);
                stack::warm_up();
                state = self.lock();
            }
            if is_last {
                while !state.is_cut_off {
                    state = self.wait(state);
                }
                return true;
            }
        }
    }

    // The thread that reads

    fn read(&self, stream: TcpStream, number: u64) {
        let ours = stream.local_addr().ok();
        let mut lines = BufReader::new(stream);
        let mut line = Vec::new();
        loop {
            line.clear();
            if lines.read_until(b'\n', &mut line).unwrap_or(0) == 0 {
                break;
            }
            let text = String::from_utf8_lossy(&line);
            if text.starts_with("HTTP/") && !text.contains(" 200 ") {
                break; // that is not the collector
            }
            if !text.starts_with('[') {
                continue;
            }
            let Some(rules) = json::parse(text.trim()).map(|list| Rule::list(&list)) else { continue };
            let mut state = self.lock();
            if state.connection != number {
                break;
            }
            state.rules = Arc::new(rules);
            if state.phase == Phase::Waiting {
                state.phase = Phase::Known;
            }
            self.wake(state);
        }
        let stream = lines.into_inner();
        if stream.local_addr().ok() != ours {
            std::mem::forget(stream); // see write_all()
        }
    }
}

const STACK: usize = 1024 * 1024;

/// A thread that takes no signals: they are for the app, which may have blocked
/// them in all of its own threads to wait for them in one.
#[cfg(unix)]
pub fn start_thread(run: impl FnOnce() + Send + 'static) -> Option<()> {
    let before = signals::block();
    let started = threads::start(Box::new(run));
    signals::restore(&before);
    started
}

#[cfg(not(unix))]
pub fn start_thread(run: impl FnOnce() + Send + 'static) -> Option<()> {
    std::thread::Builder::new().name("netbridge".into()).stack_size(STACK).spawn(run).ok().map(drop)
}

/// Threads of the system, and not of std. Newer versions of std take a lock of their own when a thread starts and
/// when it ends. A process that was forked in such a moment has that lock taken for good, and no thread of std ever
/// runs in it. Ours have to: else its calls are lost, and it waits for a collector that it never gets to.
#[cfg(unix)]
mod threads {
    use std::ffi::c_void;
    use std::panic::{catch_unwind, AssertUnwindSafe};

    /// At least as large as the pthread_attr_t of any system.
    type Attributes = [u64; 16];
    type Run = Box<dyn FnOnce() + Send>;

    extern "C" {
        fn pthread_attr_init(attributes: *mut Attributes) -> i32;
        fn pthread_attr_setstacksize(attributes: *mut Attributes, size: usize) -> i32;
        fn pthread_attr_destroy(attributes: *mut Attributes) -> i32;
        fn pthread_create(thread: *mut usize, attributes: *const Attributes, main: extern "C" fn(*mut c_void) -> *mut c_void, argument: *mut c_void) -> i32;
        fn pthread_detach(thread: usize) -> i32;
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn name() {
        extern "C" {
            fn prctl(option: i32, ...) -> i32;
        }
        const PR_SET_NAME: i32 = 15;
        // Safety: it reads the text up to its end, and names this thread.
        unsafe { prctl(PR_SET_NAME, b"netbridge\0".as_ptr()) };
    }

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    fn name() {
        extern "C" {
            fn pthread_setname_np(name: *const u8) -> i32;
        }
        // Safety: it reads the text up to its end, and names this thread.
        unsafe { pthread_setname_np(b"netbridge\0".as_ptr()) };
    }

    #[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios")))]
    fn name() {}

    extern "C" fn main(run: *mut c_void) -> *mut c_void {
        // Safety: it is the box that start() has made, and only this thread has it.
        let run = unsafe { Box::from_raw(run as *mut Run) };
        // A panic must not get out of here: the process would end.
        let _ = catch_unwind(AssertUnwindSafe(|| {
            name();
            run()
        }));
        std::ptr::null_mut()
    }

    pub fn start(run: Run) -> Option<()> {
        let mut attributes: Attributes = [0; 16];
        let mut thread = 0usize;
        let run = Box::into_raw(Box::new(run));
        // Safety: functions of C that take these. What they point to is large enough and lives until they return.
        let started = unsafe {
            if pthread_attr_init(&mut attributes) != 0 {
                drop(Box::from_raw(run));
                return None;
            }
            pthread_attr_setstacksize(&mut attributes, super::STACK);
            let failed = pthread_create(&mut thread, &attributes, main, run as *mut c_void);
            pthread_attr_destroy(&mut attributes);
            failed == 0
        };
        if !started {
            // Safety: no thread has got it.
            drop(unsafe { Box::from_raw(run) });
            return None;
        }
        // Safety: it is the thread from above, which nobody waits for.
        unsafe { pthread_detach(thread) };
        Some(())
    }
}

#[cfg(unix)]
mod signals {
    /// At least as large as the sigset_t of any system.
    pub type Set = [u64; 32];

    extern "C" {
        fn sigfillset(set: *mut Set) -> i32;
        fn pthread_sigmask(how: i32, set: *const Set, before: *mut Set) -> i32;
    }

    const SIG_SETMASK: i32 = if cfg!(any(target_os = "linux", target_os = "android")) { 2 } else { 3 };

    pub fn block() -> Option<Set> {
        let mut all: Set = [0; 32];
        let mut before: Set = [0; 32];
        // Safety: both are large enough, and nothing but the mask of this thread changes.
        let done = unsafe { sigfillset(&mut all) == 0 && pthread_sigmask(SIG_SETMASK, &all, &mut before) == 0 };
        done.then_some(before)
    }

    pub fn restore(before: &Option<Set>) {
        if let Some(before) = before {
            // Safety: as above.
            unsafe { pthread_sigmask(SIG_SETMASK, before, std::ptr::null_mut()) };
        }
    }
}

/// For the thread that writes: waits for something new, but no longer than that. True if the process ends.
pub fn rest(time: Duration) -> bool {
    let Some(link) = existing() else { return true };
    let state = link.lock();
    if state.is_closing {
        return true;
    }
    match link.changed.wait_timeout(state, time) {
        Ok((state, _)) => state.is_closing,
        Err(_) => true,
    }
}

pub fn is_closing() -> bool {
    existing().map_or(true, |link| link.lock().is_closing)
}

/// Whether a message may still have a body. There is too much unsent if not.
pub fn has_room() -> bool {
    existing().map_or(true, |link| link.lock().waiting < MAX_UNSENT)
}

/// Tell the collector something. `cost`: about how many bytes that takes.
pub fn send(cost: usize, line: impl FnOnce() -> String + Send + 'static) {
    let Some(link) = link() else { return };
    let mut state = link.lock();
    link.connect(&mut state);
    if state.phase == Phase::Idle || state.waiting > 2 * MAX_UNSENT {
        return;
    }
    let cost = cost + 200;
    state.waiting += cost;
    state.queue.push_back((cost, Box::new(line)));
    // Whoever waits for something else has no use for being woken with each.
    if state.queue.len() == 1 {
        link.changed.notify_all();
    }
}

fn known_rules(state: &State) -> Option<Arc<Vec<Rule>>> {
    (state.phase != Phase::Waiting || Instant::now() >= state.wait_until).then(|| state.rules.clone())
}

/// The mock rules. The first list is waited for, but not for long.
pub fn poll_rules(cx: &mut Context<'_>) -> Poll<Arc<Vec<Rule>>> {
    let Some(link) = link() else { return Poll::Ready(Default::default()) };
    let mut state = link.lock();
    link.connect(&mut state);
    if let Some(rules) = known_rules(&state) {
        return Poll::Ready(rules);
    }
    if !state.wakers.iter().any(|waker| waker.will_wake(cx.waker())) {
        state.wakers.push(cx.waker().clone());
    }
    Poll::Pending
}

/// The same where nothing can be awaited.
pub fn wait_for_rules() -> Arc<Vec<Rule>> {
    let Some(link) = link() else { return Default::default() };
    let mut state = link.lock();
    link.connect(&mut state);
    loop {
        if let Some(rules) = known_rules(&state) {
            return rules;
        }
        let left = state.wait_until.saturating_duration_since(Instant::now());
        state = match link.changed.wait_timeout(state, left) {
            Ok((state, _)) => state,
            Err(poisoned) => poisoned.into_inner().0,
        };
    }
}

/// The app makes a call with a client that netbridge can't see.
pub fn unseen(client: &'static str) {
    static TOLD: AtomicBool = AtomicBool::new(false); // each crate that calls this has one client
    if !is_active() || TOLD.swap(true, Ordering::Relaxed) {
        return;
    }
    quiet("unseen", (), || send(0, move || Message::new().text("kind", "unseen").text("client", client).done()));
}

/// The app takes connections on that port.
pub fn listening(address: std::io::Result<SocketAddr>) {
    if !is_active() {
        return;
    }
    quiet("listening", (), || {
        if let Ok(address) = address {
            send(0, move || Message::new().text("kind", "listen").number("pid", std::process::id() as f64).number("port", address.port() as f64).done());
        }
    });
}
