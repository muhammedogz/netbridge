//! Handlers that run futures in other ways than most, next to calls that no
//! request is the reason for. Those have a name that begins with `own-`.
use crate::cases::{origin, Result};
use axum::{extract::OriginalUri, routing::get, Router};
use futures_util::{stream, StreamExt};
use std::{io, sync::{Mutex, OnceLock}, thread, time::Duration};
use tokio::{runtime::{Builder, Handle, Runtime}, task};

async fn call(name: &str) {
    reqwest::get(origin("/json", name)).await.unwrap().text().await.unwrap();
}

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Has one thread, and is made by the first request that wants it.
fn made_late() -> &'static Runtime {
    static ONE: OnceLock<Runtime> = OnceLock::new();
    ONE.get_or_init(|| Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap())
}

/// Only runs while a handler waits for something in it.
fn driven() -> &'static Mutex<Runtime> {
    static ONE: OnceLock<Mutex<Runtime>> = OnceLock::new();
    ONE.get_or_init(|| Mutex::new(Builder::new_current_thread().enable_all().build().unwrap()))
}

async fn in_place() {
    task::block_in_place(|| {
        thread::sleep(Duration::from_millis(400));
        Handle::current().block_on(call("in-place"));
    });
}

async fn runtime() {
    task::block_in_place(|| {
        made_late().block_on(call("in-runtime"));
        driven().lock().unwrap().block_on(async {
            pause(200).await;
            call("in-driven").await;
        });
        let local = task::LocalSet::new();
        local.block_on(&driven().lock().unwrap(), async { task::spawn_local(call("in-local")).await.unwrap() });
    });
}

/// Sends a body that makes a call of its own, on a connection that is there for another request.
async fn upload(OriginalUri(uri): OriginalUri) {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    let name = uri.query().unwrap().to_string();
    let url = origin("/echo", &format!("in-{name}"));
    let parts = stream::iter([1, 2]).then(move |n| {
        let name = format!("in-{name}-{n}");
        async move {
            call(&name).await;
            io::Result::Ok("part")
        }
    });
    CLIENT.get_or_init(reqwest::Client::new).post(url).body(reqwest::Body::wrap_stream(parts)).send().await.unwrap().text().await.unwrap();
}

async fn all() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let own = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new().route("/place", get(in_place)).route("/runtime", get(runtime)).route("/upload", get(upload));
    tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
    let ask = |path: &'static str| reqwest::get(format!("{own}{path}"));

    let ticking = tokio::spawn(async {
        for _ in 0..8 {
            call("own-ticking").await;
            pause(100).await;
        }
    });
    pause(50).await;
    ask("/place").await.unwrap();
    ticking.await.unwrap();

    driven().lock().unwrap().spawn(async {
        pause(50).await;
        call("own-driven").await;
    });
    ask("/runtime").await.unwrap();
    made_late().spawn(call("own-runtime")).await.unwrap();
    ask("/upload?one").await.unwrap();
    ask("/upload?two").await.unwrap();
}

pub fn run() -> Result<()> {
    thread::spawn(|| Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap().block_on(all())).join().unwrap();
    println!("done");
    Ok(())
}

/// With a clock that only goes on when there is nothing to do: how a call goes that may take five seconds.
pub fn stopped_clock() -> Result<()> {
    use http_body_util::{BodyExt, Empty};
    use hyper_util::{client::legacy::Client, rt::{TokioExecutor, TokioIo}};
    use tokio::{io::{AsyncReadExt, AsyncWriteExt, DuplexStream}, time::{timeout, Instant}};

    /// A connection to a server in this process, as a test would have it.
    #[derive(Clone)]
    struct Here;
    struct Io(TokioIo<DuplexStream>);
    impl tower::Service<hyper::Uri> for Here {
        type Response = Io;
        type Error = io::Error;
        type Future = std::future::Ready<io::Result<Io>>;
        fn poll_ready(&mut self, _: &mut std::task::Context<'_>) -> std::task::Poll<io::Result<()>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn call(&mut self, _: hyper::Uri) -> Self::Future {
            let (ours, mut theirs) = tokio::io::duplex(1024);
            tokio::spawn(async move {
                let _ = theirs.read(&mut [0; 1024]).await;
                let _ = theirs.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok").await;
            });
            std::future::ready(Ok(Io(TokioIo::new(ours))))
        }
    }
    impl hyper_util::client::legacy::connect::Connection for Io {
        fn connected(&self) -> hyper_util::client::legacy::connect::Connected {
            hyper_util::client::legacy::connect::Connected::new()
        }
    }
    impl hyper::rt::Read for Io {
        fn poll_read(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: hyper::rt::ReadBufCursor<'_>) -> std::task::Poll<io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_read(cx, buf)
        }
    }
    impl hyper::rt::Write for Io {
        fn poll_write(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8]) -> std::task::Poll<io::Result<usize>> {
            std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
        }
        fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_flush(cx)
        }
        fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
        }
    }

    let runtime = Builder::new_current_thread().enable_all().start_paused(true).build()?;
    runtime.block_on(async {
        let client = Client::builder(TokioExecutor::new()).build::<_, Empty<bytes::Bytes>>(Here);
        for path in ["first", "late", "answer"] {
            let since = Instant::now();
            let result = timeout(Duration::from_secs(5), client.get(format!("http://here.test/{path}").parse().unwrap())).await;
            let said = match result {
                Ok(Ok(res)) => format!("{} {:?}", res.status(), res.into_body().collect().await.unwrap().to_bytes()),
                Ok(Err(error)) => error.to_string(),
                Err(error) => error.to_string(),
            };
            println!("{path} {said} after {:?}", since.elapsed());
        }
    });
    Ok(())
}

/// Forks at some points after a call, as a program does that goes on in the background.
pub fn forks() -> Result<()> {
    extern "C" {
        fn fork() -> i32;
        fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
        fn kill(pid: i32, signal: i32) -> i32;
    }
    let mut children = vec![];
    for n in 0..12 {
        // A stack that there was not yet, so that its lines are to be found.
        // Not with reqwest: that reads the proxies of the system, which macOS forbids after a fork.
        fn deep(n: u32) {
            if n > 0 { std::hint::black_box(deep(n - 1)) } else { drop(ureq::get(origin("/json", "before")).call()) }
        }
        deep(n);
        thread::sleep(Duration::from_millis(n as u64 * 4));
        let pid = unsafe { fork() };
        if pid == 0 {
            let trace = std::backtrace::Backtrace::force_capture().to_string();
            deep(n);
            let status = ureq::get(origin("/json", "forked")).call().map_or(0, |res| res.status().as_u16());
            std::process::exit(if trace.contains("forks") && status == 200 { 3 } else { 4 });
        }
        children.push(pid);
    }
    for pid in children {
        let mut status = 0;
        let mut left = 500;
        while unsafe { waitpid(pid, &mut status, 1) } == 0 {
            thread::sleep(Duration::from_millis(20));
            left -= 1;
            if left == 0 {
                unsafe { kill(pid, 9) };
            }
        }
        println!("{status}");
    }
    Ok(())
}
