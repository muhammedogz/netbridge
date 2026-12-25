//! Mock rules. The collector has them, and sends a new list whenever they
//! change. A call that a rule answers goes to the collector, which knows how to.

use super::clock::is_paused;
use super::json::Value;
use super::link::{config, start_thread};
use std::future::Future;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::pin::Pin;
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct Rule {
    pub id: String,
    method: String,
    url: String,
    is_exact: bool,
    pub delay: Duration,
    pub fail: Option<String>,
    pub has_response: bool,
}

impl Rule {
    /// The rules that are on.
    pub fn list(value: &Value) -> Vec<Rule> {
        let Value::List(rules) = value else { return Vec::new() };
        rules.iter().filter_map(Rule::read).collect()
    }

    fn read(value: &Value) -> Option<Rule> {
        let is = |key| value.get(key).map_or(false, Value::truthy);
        let text = |key| value.get(key).and_then(Value::text).unwrap_or("").to_string();
        if !is("enabled") || !is("url") {
            return None;
        }
        let delay = value.get("delayMs").and_then(Value::number).filter(|ms| *ms > 0.0 && *ms < 1e10).unwrap_or(0.0);
        Some(Rule {
            id: text("id"),
            method: text("method"),
            url: text("url"),
            is_exact: is("exact"),
            delay: Duration::from_micros((delay * 1000.0) as u64),
            fail: Some(text("fail")).filter(|fail| !fail.is_empty()),
            has_response: is("response"),
        })
    }

    pub fn matches(&self, method: &str, url: &str) -> bool {
        if !self.method.is_empty() && !self.method.eq_ignore_ascii_case(method) {
            return false;
        }
        if self.is_exact {
            return url == self.url;
        }
        let url = url.to_lowercase();
        let pattern = self.url.to_lowercase();
        // `*` is for anything, so that what is between two of them can be looked for from left to right.
        let Some((first, others)) = pattern.split_once('*') else { return url.contains(&pattern) };
        let Some(mut rest) = url.strip_prefix(first) else { return false };
        let (middle, last) = others.rsplit_once('*').unwrap_or(("", others));
        for part in middle.split('*') {
            match rest.split_once(part) {
                Some((_, after)) if !part.is_empty() => rest = after,
                None => return false,
                _ => {}
            }
        }
        rest.ends_with(last)
    }

    /// What the rule does. `response` and `fail` keep a call from the real backend, `delay` holds the answer back.
    pub fn action(&self) -> &'static str {
        if self.fail.is_some() {
            "fail"
        } else if self.has_response {
            "response"
        } else {
            "delay"
        }
    }
}

/// What the collector says in place of the backend.
pub struct Answer {
    pub status: u16,
    pub reason: String,
    pub headers: Vec<(String, Vec<u8>)>,
    pub body: Vec<u8>,
}

/// The way to who answers. If the collector is gone, a call has to go to the real backend.
pub fn dial() -> Option<TcpStream> {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], config()?.port)), Duration::from_secs(2)).ok()
}

/// Has the collector answer for a rule. It waits for as long as the rule says.
pub fn answer(mut stream: TcpStream, id: &str) -> Option<Answer> {
    let config = config()?;
    let mut path = String::new();
    for byte in id.bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' => path.push(byte as char),
            _ => path.push_str(&format!("%{:02X}", byte)),
        }
    }
    let head = format!("GET /__mock/{} HTTP/1.1\r\nhost: 127.0.0.1:{}\r\nx-netbridge-token: {}\r\nconnection: close\r\n\r\n", path, config.port, config.token);
    stream.write_all(head.as_bytes()).ok()?;
    let mut all = Vec::new();
    stream.read_to_end(&mut all).ok()?;
    read_answer(&all)
}

fn read_answer(all: &[u8]) -> Option<Answer> {
    let end = all.windows(4).position(|four| four == b"\r\n\r\n")?;
    let mut lines = all.get(..end)?.split(|byte| *byte == b'\n').map(|line| line.strip_suffix(b"\r").unwrap_or(line));
    let first = String::from_utf8_lossy(lines.next()?).into_owned();
    let mut words = first.splitn(3, ' ').skip(1);
    let status = words.next()?.parse().ok()?;
    let reason = words.next().unwrap_or("").to_string();
    let mut body = all.get(end + 4..)?.to_vec();
    let mut headers = Vec::new();
    for line in lines {
        let colon = line.iter().position(|byte| *byte == b':')?;
        let name = String::from_utf8_lossy(line.get(..colon)?).to_ascii_lowercase();
        let value = line.get(colon + 1..)?;
        let value = value.strip_prefix(b" ").unwrap_or(value).to_vec();
        match &*name {
            "transfer-encoding" => body = dechunk(&body)?,
            // These are about the connection to the collector.
            "connection" | "keep-alive" => {}
            _ => headers.push((name, value)),
        }
    }
    Some(Answer { status, reason, headers, body })
}

fn dechunk(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let end = data.windows(2).position(|two| two == b"\r\n")?;
        let size = usize::from_str_radix(std::str::from_utf8(data.get(..end)?).ok()?.trim(), 16).ok()?;
        if size == 0 {
            return Some(out);
        }
        let start = end + 2;
        out.extend_from_slice(data.get(start..start.checked_add(size)?)?);
        data = data.get(start + size + 2..)?;
    }
}

enum Slot<T> {
    Waiting(Option<Waker>),
    Done(T),
    Dropped,
}

/// Something that a thread does, to be awaited on any runtime.
pub struct Offload<T>(Arc<(Mutex<Slot<T>>, Condvar)>);

impl<T: Send + 'static> Offload<T> {
    /// `otherwise` is the result if there can't be another thread.
    pub fn new(work: impl FnOnce() -> T + Send + 'static, otherwise: T) -> Offload<T> {
        let shared = Arc::new((Mutex::new(Slot::Waiting(None)), Condvar::new()));
        let theirs = shared.clone();
        if start_thread(move || finish(&theirs, work())).is_none() {
            finish(&shared, otherwise);
        }
        Offload(shared)
    }
}

impl Offload<()> {
    /// Waits until then. The thread for it ends early if nobody waits any more.
    pub fn sleep(until: Instant) -> Offload<()> {
        let shared = Arc::new((Mutex::new(Slot::Waiting(None)), Condvar::new()));
        let theirs: Arc<(Mutex<Slot<()>>, Condvar)> = shared.clone();
        let started = start_thread(move || {
            let mut slot = theirs.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            loop {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() || matches!(*slot, Slot::Dropped) {
                    break;
                }
                slot = match theirs.1.wait_timeout(slot, left) {
                    Ok((slot, _)) => slot,
                    Err(poisoned) => poisoned.into_inner().0,
                };
            }
            drop(slot);
            finish(&theirs, ());
        });
        if started.is_none() {
            finish(&shared, ());
        }
        Offload(shared)
    }
}

fn finish<T>(shared: &(Mutex<Slot<T>>, Condvar), result: T) {
    let mut slot = shared.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Slot::Waiting(waker) = std::mem::replace(&mut *slot, Slot::Done(result)) {
        drop(slot);
        shared.1.notify_all();
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

impl<T> Future for Offload<T> {
    type Output = T;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<T> {
        let mut slot = self.0 .0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if matches!(*slot, Slot::Waiting(_)) && is_paused() {
            while matches!(*slot, Slot::Waiting(_)) {
                slot = self.0 .1.wait(slot).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        }
        match std::mem::replace(&mut *slot, Slot::Waiting(Some(cx.waker().clone()))) {
            Slot::Done(result) => {
                *slot = Slot::Dropped;
                Poll::Ready(result)
            }
            _ => Poll::Pending,
        }
    }
}

impl<T> Drop for Offload<T> {
    fn drop(&mut self) {
        let mut slot = self.0 .0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = std::mem::replace(&mut *slot, Slot::Dropped);
        drop(slot);
        drop(before);
        self.0 .1.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patterns() {
        let rule = |url: &str, exact| {
            let text = format!(r#"[{{"id":"a","enabled":true,"method":"","url":"{}","exact":{}}}]"#, url, exact);
            Rule::list(&super::super::json::parse(&text).unwrap()).remove(0)
        };
        assert!(rule("/Json", false).matches("GET", "http://a/json?x"));
        assert!(!rule("/json", true).matches("GET", "http://a/json"));
        assert!(rule("http://*/b*c", false).matches("GET", "http://a/bxc"));
        assert!(!rule("http://*/b*c", false).matches("GET", "http://a/bxcd"));
        assert!(rule("*?late*", false).matches("GET", "http://a/b?late=1"));
        assert!(!rule("ab*ba", false).matches("GET", "aba"));
        assert!(rule("a*", false).matches("GET", "a"));
    }

    #[test]
    fn answers() {
        let one = read_answer(b"HTTP/1.1 418 I'm a teapot\r\nX-Mock: yes\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n").unwrap();
        assert_eq!((one.status, &*one.reason, &*one.body), (418, "I'm a teapot", &b"abc"[..]));
        assert_eq!(one.headers, vec![("x-mock".to_string(), b"yes".to_vec())]);
        assert!(read_answer(b"HTTP/1.1 200 OK\r\n").is_none());
    }
}
