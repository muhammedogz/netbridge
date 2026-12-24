//! The lines of the app that led to a call. Taking a backtrace is cheap, but
//! finding the names and lines for it isn't. So a call only takes one, and the
//! thread that writes to the collector does the rest.

use std::backtrace::{Backtrace, BacktraceStatus};
use std::sync::Arc;

const MAX_LINES: usize = 5;

/// Crates that send what others ask them to, and those that run futures.
const CLIENTS: &[&str] = &[
    "hyper", "hyper-util", "hyper-tls", "hyper-rustls", "reqwest", "reqwest-middleware", "reqwest-retry", "tonic", "tonic-prost", "tower",
    "tower-http", "tower-service", "tokio", "tokio-util", "tokio-stream", "futures-util", "futures-executor", "futures-core", "async-stream",
    "async-trait", "ureq", "ureq-proto", "h2", "http", "http-body", "http-body-util", "tracing", "pin-project", "pin-project-lite",
];

#[derive(Clone)]
pub struct Stack(Arc<Backtrace>);

#[derive(Debug, PartialEq)]
pub struct Line {
    pub file: String,
    pub line: u32,
    pub name: String,
}

pub fn capture() -> Option<Stack> {
    let trace = Backtrace::force_capture();
    match trace.status() {
        BacktraceStatus::Captured => Some(Stack(Arc::new(trace))),
        _ => None,
    }
}

impl Stack {
    pub fn lines(&self) -> Vec<Line> {
        // Only in this form it has whole paths.
        app_lines(&format!("{:#}", self.0))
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
