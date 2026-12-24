//! Added to ureq 3 by netbridge: what its patched files call. It has an agent of
//! its own in here, as ureq knows nothing of tokio, where that of the others is.
#![allow(dead_code, missing_docs)]

mod agent;

use crate::http::{HeaderMap, Response, StatusCode, Uri};
use crate::transport::{Buffers, LazyBuffers, NextTimeout, Transport};
use crate::Error;
use agent::{latin1, Action, Answer, Call, Outgoing};
use std::cell::{Cell, RefCell};
use std::fmt;
use std::time::{Duration, Instant};

fn pairs(headers: &HeaderMap) -> Vec<(String, String)> {
    headers.iter().map(|(name, value)| (name.as_str().to_string(), latin1(value.as_bytes()))).collect()
}

/// A request that is under way. One that is redirected makes another.
pub(crate) struct Sent {
    call: Call,
    /// Whether there is a body that the app reads.
    has_body: Cell<bool>,
}

pub(crate) fn start(method: &str, uri: &Uri, headers: &HeaderMap) -> Option<Sent> {
    let out = Outgoing::new(method, || uri.to_string(), || pairs(headers))?;
    out.wait_for_rules();
    Some(Sent { call: out.start(), has_body: Cell::new(false) })
}

/// The headers, with those that ureq adds.
pub(crate) fn headers<E>(sent: &Option<Sent>, headers: impl FnOnce() -> Result<HeaderMap, E>) {
    if let Some(sent) = sent {
        if let Ok(headers) = headers() {
            sent.call.request_headers(|| pairs(&headers));
        }
    }
}

pub(crate) fn body(sent: &Option<Sent>, data: &[u8]) {
    if let Some(sent) = sent {
        sent.call.request_body(data);
    }
}

pub(crate) fn response(sent: &Option<Sent>, response: &Response<()>) {
    if let Some(sent) = sent {
        let status = response.status();
        sent.call.response(status.as_u16(), status.canonical_reason().unwrap_or(""), || pairs(response.headers()), false);
    }
}

pub(crate) fn done<T>(sent: Option<Sent>, result: Result<T, Error>) -> Result<T, Error> {
    if let Some(sent) = sent {
        match &result {
            Ok(_) if sent.has_body.get() => {}
            Ok(_) => sent.call.end(false),
            Err(error) => sent.call.fail(|| error.to_string()),
        }
    }
    result
}

/// Waits until then, but not longer than the app would.
fn wait(until: Option<Instant>, timeout: &NextTimeout) -> Result<(), Error> {
    let left = until.map_or(Duration::ZERO, |until| until.saturating_duration_since(Instant::now()));
    let limit = match timeout.after {
        crate::transport::time::Duration::Exact(limit) => limit,
        _ => Duration::MAX,
    };
    std::thread::sleep(left.min(limit));
    if left > limit { Err(Error::Timeout(timeout.reason)) } else { Ok(()) }
}

/// Holds back the answer for as long as a mock rule says.
pub(crate) fn hold(sent: &Option<Sent>, timeout: impl FnOnce() -> NextTimeout) -> Result<(), Error> {
    match sent.as_ref().and_then(|sent| sent.call.until()) {
        Some(until) => wait(Some(until), &timeout()),
        None => Ok(()),
    }
}

// ===== mocks =====

thread_local! {
    /// The call that this thread wants a connection for, if a rule has another answer.
    static DIVERTED: RefCell<Option<Call>> = const { RefCell::new(None) };
}

/// For as long as this is there, connect() gives a connection to nowhere.
pub(crate) struct Diverted;

pub(crate) fn divert(sent: &Option<Sent>) -> Option<Diverted> {
    let call = sent.as_ref().map(|sent| &sent.call).filter(|call| !matches!(call.action(), Action::Go))?;
    DIVERTED.try_with(|diverted| diverted.replace(Some(call.clone()))).ok()?;
    Some(Diverted)
}

impl Drop for Diverted {
    fn drop(&mut self) {
        let _ = DIVERTED.try_with(|diverted| diverted.replace(None));
    }
}

fn diverted() -> Option<Call> {
    DIVERTED.try_with(|diverted| diverted.try_borrow().ok()?.clone()).ok()?
}

pub(crate) fn is_diverted() -> bool {
    diverted().is_some()
}

pub(crate) fn connect(timeout: &NextTimeout) -> Option<Result<Box<dyn Transport>, Error>> {
    let call = diverted()?;
    if let Action::Fail(error) = call.action() {
        return Some(wait(call.until(), timeout).and(Err(Error::Io(error))));
    }
    Some(match call.answer_now() {
        Some(answer) => Ok(Box::new(Mock { left: written(answer), buffers: LazyBuffers::new(64 * 1024, 64 * 1024) })),
        None => Err(Error::ConnectionFailed),
    })
}

/// The answer as a server would send it.
fn written(Answer { status, reason, headers, body }: Answer) -> Vec<u8> {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    let clean = |text: &str| text.replace(['\r', '\n'], " ");
    let mut text = format!("HTTP/1.1 {} {}\r\n", status.as_u16(), clean(&reason)).into_bytes();
    for (name, value) in headers {
        if !["content-length", "transfer-encoding", "connection"].contains(&name.to_ascii_lowercase().as_str()) {
            text.extend_from_slice(clean(&name).as_bytes());
            text.extend_from_slice(b": ");
            text.extend(value.into_iter().filter(|byte| !matches!(byte, b'\r' | b'\n')));
            text.extend_from_slice(b"\r\n");
        }
    }
    if !matches!(status.as_u16(), 100..=199 | 204 | 304) {
        text.extend_from_slice(format!("content-length: {}\r\n", body.len()).as_bytes());
    }
    text.extend_from_slice(b"\r\n");
    text.extend_from_slice(&body);
    text
}

/// A connection with a mock rule at the other end.
struct Mock {
    left: Vec<u8>,
    buffers: LazyBuffers,
}

impl fmt::Debug for Mock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Mock")
    }
}

impl Transport for Mock {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, _: usize, _: NextTimeout) -> Result<(), Error> {
        Ok(())
    }

    fn await_input(&mut self, _: NextTimeout) -> Result<bool, Error> {
        let room = self.buffers.input_append_buf();
        let size = room.len().min(self.left.len());
        for (to, from) in room.iter_mut().zip(self.left.drain(..size)) {
            *to = from;
        }
        self.buffers.input_appended(size);
        Ok(size > 0)
    }

    fn is_open(&mut self) -> bool {
        false
    }

    fn is_tls(&self) -> bool {
        true
    }
}

// ===== the body of a response =====

pub(crate) struct Tee(Option<Call>);

pub(crate) fn tee(sent: &Option<Sent>) -> Option<Tee> {
    let sent = sent.as_ref()?;
    sent.has_body.set(true);
    Some(Tee(Some(sent.call.clone())))
}

pub(crate) fn read(tee: &mut Option<Tee>, result: &Result<usize, Error>, buf: &[u8], is_end: bool) {
    let Some(call) = tee.as_mut().and_then(|tee| tee.0.as_ref()) else { return };
    match result {
        Ok(size) => {
            call.response_body(buf.get(..*size).unwrap_or(&[]));
            if !is_end && (*size > 0 || buf.is_empty()) {
                return;
            }
            call.end(false);
        }
        Err(error) => call.fail(|| error.to_string()),
    }
    *tee = None;
}

impl Drop for Tee {
    fn drop(&mut self) {
        if let Some(call) = self.0.take() {
            call.end(true);
        }
    }
}
