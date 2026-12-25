//! What both apps do: calls with reqwest, and a server that makes some.
//! Every call has the name of its case in the url. The tests look for that name
//! in the lines of a call too, so each case is a function of its own.
use axum::{extract::OriginalUri, http::StatusCode, routing::get, Router};
use futures_util::{stream, StreamExt};
use std::{env, future::Future, io, pin::Pin, sync::OnceLock, time::Duration};

pub type Result<T = String> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub type Case = Pin<Box<dyn Future<Output = Result> + Send>>;

/// Runs it off the runtime, as clients that block want it.
pub fn blocking(case: fn(&str) -> Result, name: &'static str) -> Case {
    Box::pin(async move { tokio::task::spawn_blocking(move || case(name)).await? })
}

macro_rules! cases {
    (async { $($name:ident)* } blocking { $($blocking:ident)* }) => {
        pub fn cases() -> Vec<(&'static str, fn() -> $crate::cases::Case)> {
            vec![
                $((stringify!($name), || Box::pin($name(stringify!($name)))),)*
                $((stringify!($blocking), || $crate::cases::blocking($blocking, stringify!($blocking))),)*
            ]
        }
    };
}
pub(crate) use cases;

pub fn origin(path: &str, case: &str) -> String {
    let sign = if path.contains('?') { '&' } else { '?' };
    format!("{}{}{}case={}", env::var("ORIGIN").expect("ORIGIN"), path, sign, case)
}

pub static OWN: OnceLock<String> = OnceLock::new();

/// The address of the server in this app.
pub fn own(path: &str, case: &str) -> String {
    let sign = if case.is_empty() { "" } else { "?case=" };
    format!("http://{}{path}{sign}{case}", OWN.get().expect("the server"))
}

/// The same text with and without netbridge: all of it, but for addresses.
pub fn why(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut next = error.source();
    while let Some(error) = next {
        text = format!("{text}: {error}");
        next = error.source();
    }
    let origin = env::var("ORIGIN").unwrap_or_default();
    text.replace(origin.trim_start_matches("http://"), "ORIGIN").replace(OWN.get().map_or("OWN", |own| own), "OWN")
}

pub fn short(text: String) -> String {
    if text.len() > 200 { format!("{} bytes", text.len()) } else { text }
}

mod with_reqwest {
    use super::*;
    use reqwest::{redirect::Policy, Body, Client, Response};

    cases! {
        async {
            rqGet rqPost rqForm rqUpload rqHead rqGzip rqNotFound rqRedirect rqNoRedirect rqRefused rqTooSlow rqCancelled rqGivenUp
            rqStatusOnly rqClosedByTheServer rqAtTheSameTime rqSpawned rqPassword rqBig rqBadUrl
        }
        blocking { rbGet rbPost rbUpload rbRefused rbInAThread }
    }

    async fn told(res: Response) -> Result {
        let status = res.status();
        let of = res.headers().get("content-type").map(|kind| format!(" {kind:?}")).unwrap_or_default();
        Ok(format!("{status}{of} {}", short(res.text().await?)))
    }

    async fn rqGet(case: &str) -> Result {
        told(Client::new().get(origin("/json", case)).header("x-of", "the app").send().await?).await
    }

    async fn rqPost(case: &str) -> Result {
        told(Client::new().post(origin("/echo", case)).body("one ü").send().await?).await
    }

    async fn rqForm(case: &str) -> Result {
        told(Client::new().post(origin("/echo", case)).form(&[("a", "b c")]).send().await?).await
    }

    async fn rqUpload(case: &str) -> Result {
        let parts = stream::iter(["one ", "two"]).then(|part| async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            io::Result::Ok(part)
        });
        told(Client::new().put(origin("/echo", case)).body(Body::wrap_stream(parts)).send().await?).await
    }

    async fn rqHead(case: &str) -> Result {
        told(Client::new().head(origin("/json", case)).send().await?).await
    }

    async fn rqGzip(case: &str) -> Result {
        told(Client::new().get(origin("/gzip", case)).send().await?).await
    }

    async fn rqNotFound(case: &str) -> Result {
        let res = reqwest::get(origin("/nowhere", case)).await?;
        res.error_for_status()?;
        Ok("found".into())
    }

    async fn rqRedirect(case: &str) -> Result {
        told(reqwest::get(origin("/moved", case)).await?).await
    }

    async fn rqNoRedirect(case: &str) -> Result {
        let client = Client::builder().redirect(Policy::none()).build()?;
        told(client.get(origin("/moved", case)).send().await?).await
    }

    async fn rqRefused(case: &str) -> Result {
        told(reqwest::get(format!("http://127.0.0.1:9/?case={case}")).await?).await
    }

    async fn rqTooSlow(case: &str) -> Result {
        told(Client::new().get(origin("/slow?times=100", case)).timeout(Duration::from_millis(500)).send().await?).await
    }

    async fn rqCancelled(case: &str) -> Result {
        let call = reqwest::get(origin("/slow-ish", case));
        Ok(format!("over in time: {}", tokio::time::timeout(Duration::from_millis(20), call).await.is_ok()))
    }

    async fn rqGivenUp(case: &str) -> Result {
        let mut res = reqwest::get(origin("/slow?times=100", case)).await?;
        Ok(format!("{:?}", res.chunk().await?))
    }

    async fn rqStatusOnly(case: &str) -> Result {
        Ok(reqwest::get(origin("/big?kb=2000", case)).await?.status().to_string())
    }

    async fn rqClosedByTheServer(case: &str) -> Result {
        told(reqwest::get(origin("/boom", case)).await?).await
    }

    async fn rqAtTheSameTime(case: &str) -> Result {
        let client = Client::new();
        let one = || async { told(client.get(origin("/json", case)).send().await?).await };
        let (a, b, c) = tokio::try_join!(one(), one(), one())?;
        Ok([a, b, c].concat())
    }

    async fn rqSpawned(case: &'static str) -> Result {
        tokio::spawn(async move {
            // Its own name isn't in a backtrace of this task, but the file and the line are.
            told(reqwest::get(origin("/json", case)).await?).await
        })
        .await?
    }

    async fn rqPassword(case: &str) -> Result {
        told(Client::new().get(origin("/private", case)).basic_auth("me", Some("secret")).send().await?).await
    }

    async fn rqBig(case: &str) -> Result {
        told(reqwest::get(origin("/big?kb=300", case)).await?).await
    }

    async fn rqBadUrl(_: &str) -> Result {
        told(reqwest::get("nonsense").await?).await
    }

    fn told_now(res: reqwest::blocking::Response) -> Result {
        Ok(format!("{} {}", res.status(), res.text()?))
    }

    fn rbGet(case: &str) -> Result {
        told_now(reqwest::blocking::get(origin("/json", case))?)
    }

    fn rbPost(case: &str) -> Result {
        told_now(reqwest::blocking::Client::new().post(origin("/echo", case)).body("one ü").send()?)
    }

    fn rbUpload(case: &str) -> Result {
        let body = reqwest::blocking::Body::new(io::Cursor::new("one two"));
        told_now(reqwest::blocking::Client::new().put(origin("/echo", case)).body(body).send()?)
    }

    fn rbRefused(case: &str) -> Result {
        told_now(reqwest::blocking::get(format!("http://127.0.0.1:9/?case={case}"))?)
    }

    fn rbInAThread(case: &str) -> Result {
        let case = case.to_string();
        std::thread::spawn(move || told_now(reqwest::blocking::get(origin("/json", &case))?)).join().expect("the thread")
    }
}

/// Requests to the server of this app. What it calls has the name of the case with `in-` in front.
mod with_a_server {
    use super::*;

    cases! {
        async {
            serverNone serverTwo serverSpawned serverBlocking serverJoined serverStream serverFails serverPanics serverMissing serverGivenUp serverHeaders
        }
        blocking {}
    }

    async fn ask(path: &str, case: &str) -> Result {
        let res = reqwest::get(own(path, case)).await?;
        Ok(format!("{} {}", res.status(), res.text().await?))
    }

    async fn serverNone(case: &str) -> Result {
        ask("/none", case).await
    }
    async fn serverTwo(case: &str) -> Result {
        ask("/two", case).await
    }
    async fn serverSpawned(case: &str) -> Result {
        ask("/spawned", case).await
    }
    async fn serverBlocking(case: &str) -> Result {
        ask("/blocking", case).await
    }
    async fn serverJoined(case: &str) -> Result {
        ask("/joined", case).await
    }
    async fn serverStream(case: &str) -> Result {
        ask("/stream", case).await
    }
    async fn serverFails(case: &str) -> Result {
        ask("/fails", case).await
    }
    async fn serverPanics(case: &str) -> Result {
        ask("/panics", case).await
    }
    async fn serverMissing(case: &str) -> Result {
        ask("/missing", case).await
    }
    async fn serverGivenUp(case: &str) -> Result {
        let call = ask("/waits", case);
        Ok(format!("over in time: {}", tokio::time::timeout(Duration::from_millis(200), call).await.is_ok()))
    }
    async fn serverHeaders(case: &str) -> Result {
        let res = reqwest::Client::new().post(own("/headers", case)).header("x-of", "the app").body("a body").send().await?;
        let server = res.headers().get("x-server").cloned();
        Ok(format!("{} {server:?} {}", res.status(), res.text().await?))
    }
}

/// The call that a route makes for the request with that url.
async fn inner(uri: &axum::http::Uri) -> String {
    let case = uri.query().and_then(|query| query.strip_prefix("case=")).unwrap_or("none");
    match reqwest::get(origin("/json", &format!("in-{case}"))).await {
        Ok(res) => res.text().await.unwrap_or_default(),
        Err(error) => why(&error),
    }
}

pub fn router() -> Router {
    Router::new()
        .route("/none", get(|| async { "nothing" }))
        .route(
            "/two",
            get(|OriginalUri(uri): OriginalUri| async move {
                let first = inner(&uri).await;
                tokio::time::sleep(Duration::from_millis(20)).await;
                first + &inner(&uri).await
            }),
        )
        .route("/spawned", get(|OriginalUri(uri): OriginalUri| async move { tokio::spawn(async move { inner(&uri).await }).await.unwrap() }))
        .route(
            "/blocking",
            get(|OriginalUri(uri): OriginalUri| async move {
                let call = move || reqwest::blocking::get(origin("/json", &format!("in-{}", &uri.query().unwrap()[5..]))).unwrap().text().unwrap();
                tokio::task::spawn_blocking(call).await.unwrap()
            }),
        )
        .route(
            "/joined",
            get(|OriginalUri(uri): OriginalUri| async move {
                let (a, b) = tokio::join!(inner(&uri), inner(&uri));
                a + &b
            }),
        )
        .route(
            "/stream",
            get(|OriginalUri(uri): OriginalUri| async move {
                crate::streamed(stream::iter(0..2).then(move |_| {
                    let uri = uri.clone();
                    async move { io::Result::Ok(inner(&uri).await) }
                }))
            }),
        )
        .route("/fails", get(|OriginalUri(uri): OriginalUri| async move { (StatusCode::INTERNAL_SERVER_ERROR, inner(&uri).await) }))
        .route(
            "/panics",
            get(|OriginalUri(uri): OriginalUri| async move {
                inner(&uri).await;
                if uri.path() == "/panics" {
                    panic!("oops");
                }
            }),
        )
        .route(
            "/waits",
            get(|OriginalUri(uri): OriginalUri| async move {
                inner(&uri).await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            }),
        )
        .route("/echo", axum::routing::post(|body: String| async move { body }))
        .route("/headers", axum::routing::post(|OriginalUri(uri): OriginalUri| async move { ([("x-server", "one")], inner(&uri).await) }))
}

/// Runs the cases with these names, or that begin with what is before a `*`, and prints what came of each.
pub async fn run(names: &[String], more: Vec<(&'static str, fn() -> Case)>) {
    // A server has a moment before the first request. In it, netbridge reads the debug info.
    tokio::time::sleep(Duration::from_millis(700)).await;
    for (name, case) in with_reqwest::cases().into_iter().chain(with_a_server::cases()).chain(more) {
        let is_wanted = |wanted: &String| wanted.strip_suffix('*').map_or(wanted == name, |start| name.starts_with(start));
        if names.iter().any(is_wanted) {
            let result = case().await.unwrap_or_else(|error| format!("error {}", why(&*error)));
            println!("{name} {}", result.replace('\n', " "));
        }
    }
}
