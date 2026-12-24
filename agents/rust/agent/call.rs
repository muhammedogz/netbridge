//! One call, as it is told to the collector.

use super::context::{self, Context, Inner as ContextInner};
use super::grpc::Frames;
use super::json::Message;
use super::link::{self, clock, config, has_room, send};
use super::mock::{self, Answer, Offload, Rule};
use super::quiet;
use super::stack::{self, Stack};
use std::future::Future;
use std::net::TcpStream;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{self, Poll};
use std::time::{Duration, Instant};

pub type Headers = Vec<(String, String)>;

/// Milliseconds between two messages that have nothing but a number of bytes.
const COUNT_EVERY: f64 = 100.0;

fn new_id() -> Arc<str> {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    // A forked process has the counter of its parent, but not its number. And ureq has a counter of its own.
    let which = &COUNTER as *const AtomicU64 as usize as u16;
    format!("{}-{:x}-{:x}-{}", std::process::id(), clock() as u64, which, COUNTER.fetch_add(1, Ordering::Relaxed)).into()
}

/// Which sides of a gRPC call are a stream of messages.
#[derive(Clone, Copy, Default)]
pub struct Shape {
    pub request_stream: bool,
    pub response_stream: bool,
}

/// Goes along with a request that is made in one place and sent in another: it knows where it came from.
#[derive(Clone)]
pub struct Carried {
    context: Context,
    pub shape: Shape,
    call: Arc<Mutex<Option<Call>>>,
}

impl Carried {
    pub fn new(shape: Shape) -> Option<Carried> {
        if !link::is_active() {
            return None;
        }
        quiet("carry", None, || {
            let now = context::now();
            let stack = now.as_ref().and_then(|c| c.stack.clone()).or_else(stack::capture);
            let context = Some(Arc::new(ContextInner { parent: now.and_then(|c| c.parent.clone()), stack }));
            Some(Carried { context, shape, call: Arc::new(Mutex::new(None)) })
        })
    }

    /// Where the request is made.
    pub fn context(&self) -> &Context {
        &self.context
    }

    /// The call, once it has begun.
    pub fn call(&self) -> Option<Call> {
        self.call.lock().ok().and_then(|call| call.clone())
    }

    pub fn begun(&self, call: &Call) {
        if let Ok(mut place) = self.call.lock() {
            *place = Some(call.clone());
        }
    }

    /// The gRPC call goes out from here.
    pub fn begin(&self, url: impl FnOnce() -> String, headers: impl FnOnce() -> Headers) {
        let _guard = context::enter(&self.context);
        if let Some(out) = Outgoing::new("POST", url, headers) {
            self.begun(&out.grpc(self.shape).start());
        }
    }

    /// For as long as the app waits for the answer.
    pub fn watch(this: &Option<Carried>) -> CarriedWatch {
        CarriedWatch(this.clone())
    }
}

/// Marks a gRPC call that has one message for an answer.
#[derive(Clone)]
pub struct Single;

/// Fails the call when this goes away before the answer is there.
pub struct CarriedWatch(Option<Carried>);

impl CarriedWatch {
    pub fn done<T, E: std::fmt::Display>(&mut self, result: &Result<T, E>) {
        if let (Some(carried), Err(error)) = (self.0.take(), result) {
            if let Some(call) = carried.call() {
                call.fail(|| error.to_string());
            }
        }
    }
}

impl Drop for CarriedWatch {
    fn drop(&mut self) {
        if let Some(call) = self.0.take().and_then(|carried| carried.call()) {
            call.fail(|| GIVEN_UP.to_string());
        }
    }
}

const GIVEN_UP: &str = "given up before there was a response";

/// A call that is about to be made.
pub struct Outgoing {
    method: String,
    url: String,
    headers: Headers,
    grpc: Option<Shape>,
    http2: bool,
    parent: Option<Arc<str>>,
    stack: Option<Stack>,
    at: f64,
}

impl Outgoing {
    /// None if that is nothing to tell about.
    pub fn new(method: &str, url: impl FnOnce() -> String, headers: impl FnOnce() -> Headers) -> Option<Outgoing> {
        if !link::is_active() {
            return None;
        }
        quiet("outgoing", None, || {
            let url = url();
            if link::is_own(&url) {
                return None;
            }
            let now = context::now();
            let stack = now.as_ref().and_then(|c| c.stack.clone());
            // Finding the lines takes a while. An app that makes more calls than that goes without.
            let stack = stack.or_else(|| if STACKS.load(Ordering::Relaxed) < MAX_STACKS { stack::capture() } else { None });
            Some(Outgoing {
                method: method.to_string(),
                url,
                headers: headers(),
                grpc: None,
                http2: false,
                parent: now.and_then(|c| c.parent.clone()),
                stack,
                at: clock(),
            })
        })
    }

    pub fn grpc(mut self, shape: Shape) -> Outgoing {
        self.grpc = Some(shape);
        self.http2 = true;
        self
    }

    pub fn http2(mut self) -> Outgoing {
        self.http2 = true;
        self
    }

    /// Waits for the mock rules, if they haven't come yet.
    pub fn rules(&self) -> impl Future<Output = ()> + Send + 'static {
        Rules
    }

    pub fn wait_for_rules(&self) {
        quiet("wait", (), || drop(link::wait_for_rules()));
    }

    /// The call goes out, or a rule says what becomes of it.
    pub fn start(mut self) -> Call {
        let rule = if self.grpc.is_some() {
            None
        } else {
            quiet("rule", None, || link::wait_for_rules().iter().find(|rule| rule.matches(&self.method, &self.url)).cloned())
        };
        let line = match &rule {
            Some(rule) if rule.has_response && rule.fail.is_none() => quiet("dial", None, mock::dial),
            _ => None,
        };
        let rule = rule.filter(|rule| line.is_some() || !rule.has_response || rule.fail.is_some());
        let call = Call::new(self.at, rule, line, self.grpc.is_some(), false);
        quiet("start", (), || {
            let (id, rule) = (call.0.id.clone(), call.0.rule.clone());
            let cost = self.url.len() + self.headers.iter().map(|(name, value)| name.len() + value.len() + 8).sum::<usize>();
            let stack = self.stack.take().map(Pending::new);
            send(cost + if stack.is_some() { 4096 } else { 0 }, move || {
                let mut message = first(&id, self.at, &self.method, &self.url, &self.headers);
                if let Some(parent) = &self.parent {
                    message = message.text("parentId", parent);
                }
                if let Some(rule) = &rule {
                    message = message.text("mocked", &rule.id).text("mockAction", rule.action());
                }
                if let Some(shape) = self.grpc {
                    message = message.text("source", "grpc").flag("requestStream", shape.request_stream).flag("responseStream", shape.response_stream);
                } else if self.http2 {
                    message = message.flag("http2", true);
                }
                message.raw("stack", &stack.map_or("[]".to_string(), |stack| stack.json())).done()
            });
        });
        call
    }
}

fn first(id: &str, at: f64, method: &str, url: &str, headers: &Headers) -> Message {
    Message::new().text("id", id).text("phase", "start").number("ts", at).number("pid", std::process::id() as f64).text("method", method).text("url", url).pairs("headers", headers)
}

/// A backtrace whose lines are still to be found.
struct Pending(Stack);

static STACKS: AtomicU64 = AtomicU64::new(0);
const MAX_STACKS: u64 = 100;

impl Pending {
    fn new(stack: Stack) -> Pending {
        STACKS.fetch_add(1, Ordering::Relaxed);
        Pending(stack)
    }

    fn json(&self) -> String {
        let lines = quiet("lines", Vec::new(), || self.0.lines());
        let lines = lines.iter().map(|line| {
            let message = Message::new().text("file", &line.file).number("line", line.line as f64);
            if line.name.is_empty() { message.done() } else { message.text("name", &line.name).done() }
        });
        format!("[{}]", lines.collect::<Vec<_>>().join(","))
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        STACKS.fetch_sub(1, Ordering::Relaxed);
    }
}

struct Rules;

impl Future for Rules {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut task::Context<'_>) -> Poll<()> {
        quiet("rules", Poll::Ready(()), || link::poll_rules(cx).map(drop))
    }
}

/// What a mock rule has for a call.
pub enum Action {
    /// Send it to the backend.
    Go,
    Fail(std::io::Error),
    Answer,
}

/// Every method tells the collector something. After the last one they do nothing.
#[derive(Clone)]
pub struct Call(Arc<Inner>);

struct Inner {
    id: Arc<str>,
    rule: Option<Rule>,
    /// To the collector, if that is to answer.
    line: Mutex<Option<TcpStream>>,
    since: Instant,
    is_grpc: bool,
    is_inbound: bool,
    over: AtomicBool,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// For the request and the response, what there is to know of the body.
    sides: [Side; 2],
    told_at: f64,
    has_response: bool,
    /// How the gRPC server says it ended, and its other trailers.
    outcome: Option<(u32, String)>,
    trailers: Headers,
}

#[derive(Default)]
struct Side {
    /// Bytes that were passed on.
    told: usize,
    /// Bytes that are only counted, but not told yet.
    counted: usize,
    frames: Option<Frames>,
}

const REQUEST: usize = 0;
const RESPONSE: usize = 1;

impl Call {
    fn new(at: f64, rule: Option<Rule>, line: Option<TcpStream>, is_grpc: bool, is_inbound: bool) -> Call {
        let state = State { told_at: at, ..State::default() };
        Call(Arc::new(Inner { id: new_id(), rule, line: Mutex::new(line), since: Instant::now(), is_grpc, is_inbound, over: AtomicBool::new(false), state: Mutex::new(state) }))
    }

    /// A request that the server of the app got.
    pub fn inbound(method: &str, url: impl FnOnce() -> String, headers: impl FnOnce() -> Headers, http2: bool) -> Option<Call> {
        if !link::is_active() {
            return None;
        }
        quiet("inbound", None, || {
            let at = clock();
            let headers = headers();
            let is_grpc = headers.iter().any(|(name, value)| name == "content-type" && value.starts_with("application/grpc"));
            let call = Call::new(at, None, None, is_grpc, true);
            let (id, method, url) = (call.0.id.clone(), method.to_string(), url());
            let cost = url.len() + headers.iter().map(|(name, value)| name.len() + value.len() + 8).sum::<usize>();
            send(cost, move || first(&id, at, &method, &url, &headers).text("source", "inbound").flag("http2", http2).raw("stack", "[]").done());
            Some(call)
        })
    }

    /// What the app does for this request.
    pub fn context(&self) -> Context {
        Some(Arc::new(ContextInner { parent: Some(self.0.id.clone()), stack: None }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn is_over(&self) -> bool {
        self.0.over.load(Ordering::Acquire)
    }

    pub fn is_grpc(&self) -> bool {
        self.0.is_grpc
    }

    fn tell(&self, state: &mut State, phase: &'static str, cost: usize, fill: impl FnOnce(Message) -> Message + Send + 'static) {
        let id = self.0.id.clone();
        let at = clock();
        state.told_at = at;
        send(cost, move || fill(Message::new().text("id", &id).text("phase", phase).number("ts", at)).done());
    }

    pub fn action(&self) -> Action {
        match &self.0.rule {
            Some(Rule { fail: Some(text), .. }) => Action::Fail(std::io::Error::new(std::io::ErrorKind::ConnectionRefused, format!("Connection refused ({})", text))),
            Some(rule) if rule.has_response => Action::Answer,
            _ => Action::Go,
        }
    }

    /// Asks the collector for the answer that the rule has.
    pub fn answer(&self) -> Offload<Option<Answer>> {
        let call = self.clone();
        Offload::new(move || call.answer_now(), None)
    }

    pub fn answer_now(&self) -> Option<Answer> {
        quiet("answer", None, || mock::answer(self.0.line.lock().ok()?.take()?, &self.0.rule.as_ref()?.id))
    }

    fn delay(&self) -> Option<Instant> {
        let delay = self.0.rule.as_ref().map(|rule| rule.delay).filter(|delay| *delay > Duration::ZERO)?;
        self.0.since.checked_add(delay)
    }

    /// Holds back the answer for as long as the rule says.
    pub fn delayed(&self) -> Option<Offload<()>> {
        quiet("delay", None, || self.delay().filter(|until| *until > Instant::now()).map(Offload::sleep))
    }

    pub fn until(&self) -> Option<Instant> {
        self.delay()
    }

    /// The headers as they go out.
    pub fn request_headers(&self, headers: impl FnOnce() -> Headers) {
        if self.is_over() {
            return;
        }
        quiet("request_headers", (), || {
            let headers = headers();
            let cost = headers.iter().map(|(name, value)| name.len() + value.len() + 8).sum();
            self.tell(&mut self.state(), "request", cost, move |message| message.pairs("headers", &headers));
        });
    }

    pub fn request_body(&self, data: &[u8]) {
        quiet("request_body", (), || self.piece(REQUEST, data, data.len()));
    }

    /// `size`: how much there was, if that isn't all of it.
    pub fn request_part(&self, data: &[u8], size: usize) {
        quiet("request_body", (), || self.piece(REQUEST, data, size));
    }

    pub fn response(&self, status: u16, reason: &str, headers: impl FnOnce() -> Headers, http2: bool) {
        if self.is_over() {
            return;
        }
        quiet("response", (), || {
            let mut state = self.state();
            let headers = self.without_outcome(&mut state, headers());
            state.has_response = true;
            let reason = reason.to_string();
            let cost = headers.iter().map(|(name, value)| name.len() + value.len() + 8).sum();
            self.tell(&mut state, "response", cost, move |message| {
                let message = message.number("status", status as f64).text("statusText", &reason).pairs("headers", &headers);
                if http2 { message.flag("http2", true) } else { message }
            });
        });
    }

    /// A gRPC server that has nothing but an error to say puts its code among the headers.
    fn without_outcome(&self, state: &mut State, headers: Headers) -> Headers {
        if !self.0.is_grpc {
            return headers;
        }
        let mut code = None;
        let mut text = String::new();
        let others = headers.into_iter().filter(|(name, value)| match &**name {
            "grpc-status" => {
                code = value.parse().ok();
                false
            }
            "grpc-message" => {
                text = unescape(value);
                false
            }
            _ => true,
        });
        let others = others.collect();
        if let Some(code) = code {
            state.outcome = Some((code, text));
        }
        others
    }

    pub fn response_body(&self, data: &[u8]) {
        quiet("response_body", (), || self.piece(RESPONSE, data, data.len()));
    }

    pub fn trailers(&self, trailers: impl FnOnce() -> Headers) {
        if self.is_over() {
            return;
        }
        quiet("trailers", (), || {
            let mut state = self.state();
            let trailers = self.without_outcome(&mut state, trailers());
            state.trailers = trailers;
        });
    }

    fn piece(&self, side: usize, data: &[u8], size: usize) {
        if self.is_over() || self.0.is_inbound || size == 0 {
            return;
        }
        let limit = if has_room() { config().map_or(0, |config| config.body_limit) } else { 0 };
        let mut state = self.state();
        let phase = if side == REQUEST { "request" } else { "body" };
        let Some(about) = state.sides.get_mut(side) else { return };
        if self.0.is_grpc {
            let mut messages = Vec::new();
            let room = limit.saturating_sub(about.told);
            about.frames.get_or_insert_with(Frames::new).feed(data, room, |message| messages.push(message));
            for one in messages {
                if let Some(about) = state.sides.get_mut(side) {
                    about.told += one.body.len();
                }
                self.tell(&mut state, phase, one.body.len() * 2, move |message| {
                    let message = message.bytes("body", &one.body);
                    if one.size > one.body.len() { message.number("size", one.size as f64) } else { message }
                });
            }
            return;
        }
        let part = data.get(..data.len().min(limit.saturating_sub(about.told))).unwrap_or(&[]).to_vec();
        about.told += part.len();
        about.counted += size;
        let size = about.counted;
        if part.is_empty() && clock() - state.told_at < COUNT_EVERY {
            return;
        }
        if let Some(about) = state.sides.get_mut(side) {
            about.counted = 0;
        }
        self.tell(&mut state, phase, part.len() * 2, move |message| {
            let message = if part.is_empty() { message } else { message.bytes("body", &part) };
            if size > part.len() { message.number("size", size as f64) } else { message }
        });
    }

    /// `cancelled`: the app didn't want the rest of the body.
    pub fn end(&self, cancelled: bool) {
        self.finish("end", cancelled, None);
    }

    pub fn fail(&self, error: impl FnOnce() -> String) {
        if !self.is_over() {
            self.finish("error", false, Some(quiet("describe", "failed".to_string(), error)));
        }
    }

    fn finish(&self, phase: &'static str, cancelled: bool, error: Option<String>) {
        if self.0.over.swap(true, Ordering::AcqRel) {
            return;
        }
        quiet("finish", (), || {
            let mut state = self.state();
            let counted = state.sides.iter_mut().map(|side| std::mem::take(&mut side.counted)).collect::<Vec<_>>();
            if let Some(size) = counted.first().copied().filter(|size| *size > 0) {
                self.tell(&mut state, "request", 0, move |message| message.number("size", size as f64));
            }
            let size = counted.last().copied().unwrap_or(0);
            let trailers = std::mem::take(&mut state.trailers);
            let outcome = state.outcome.take().or_else(|| (self.0.is_grpc && cancelled && error.is_none()).then(|| (1, String::new())));
            self.tell(&mut state, phase, error.as_ref().map_or(0, String::len) + trailers.len() * 50, move |mut message| {
                if size > 0 {
                    message = message.number("size", size as f64);
                }
                if cancelled {
                    message = message.flag("cancelled", true);
                }
                if let Some(error) = &error {
                    message = message.text("error", error);
                }
                if let Some((code, text)) = &outcome {
                    message = message.raw("grpc", &Message::new().number("code", *code as f64).text("message", text).done());
                }
                if !trailers.is_empty() {
                    message = message.pairs("trailers", &trailers);
                }
                message
            });
        });
    }

    /// For as long as the app waits for the answer.
    pub fn watch(&self) -> Watch {
        Watch(Some(self.clone()), GIVEN_UP)
    }

    /// For as long as the server of the app works on the answer.
    pub fn watch_reply(&self) -> Watch {
        Watch(Some(self.clone()), "closed before the response was complete")
    }
}

/// Says that a call failed when this goes away too early.
pub struct Watch(Option<Call>, &'static str);

impl Watch {
    pub fn call(&self) -> Option<&Call> {
        self.0.as_ref()
    }

    pub fn done(&mut self) {
        self.0 = None;
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        if let Some(call) = self.0.take() {
            call.fail(|| self.1.to_string());
        }
    }
}

/// The message of a gRPC server has `%C3%BC` for what isn't ASCII.
fn unescape(text: &str) -> String {
    let mut out = Vec::new();
    let mut rest = text.as_bytes();
    while let [first, others @ ..] = rest {
        rest = others;
        let code = others.get(..2).filter(|_| *first == b'%').and_then(|two| u8::from_str_radix(std::str::from_utf8(two).ok()?, 16).ok());
        if let Some(code) = code {
            out.push(code);
            rest = others.get(2..).unwrap_or(&[]);
        } else {
            out.push(*first);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
