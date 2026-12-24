//! Clients that only the newer app has.
use crate::cases::{cases, origin, own, Result};
use std::{env, time::{Duration, Instant}};

pub mod with_ureq {
    use super::*;
    use std::io::Read;

    cases! {
        async {}
        blocking { urGet urPost urUpload urHead urGzip urNotFound urRedirect urNoRedirect urRefused urTooSlow urGivenUp urStatusOnly urClosedByTheServer urReused urBig }
    }

    fn told(mut res: ureq::http::Response<ureq::Body>) -> Result {
        Ok(format!("{} {}", res.status(), crate::cases::short(res.body_mut().read_to_string()?)))
    }

    fn urGet(case: &str) -> Result {
        told(ureq::get(origin("/json", case)).header("x-of", "the app").call()?)
    }

    fn urPost(case: &str) -> Result {
        told(ureq::post(origin("/echo", case)).send("one ü")?)
    }

    fn urUpload(case: &str) -> Result {
        let mut body = "one ".as_bytes().chain("two".as_bytes());
        told(ureq::put(origin("/echo", case)).send(ureq::SendBody::from_reader(&mut body))?)
    }

    fn urHead(case: &str) -> Result {
        told(ureq::head(origin("/json", case)).call()?)
    }

    fn urGzip(case: &str) -> Result {
        told(ureq::get(origin("/gzip", case)).call()?)
    }

    fn urNotFound(case: &str) -> Result {
        told(ureq::get(origin("/nowhere", case)).call()?)
    }

    fn urRedirect(case: &str) -> Result {
        told(ureq::get(origin("/moved", case)).call()?)
    }

    fn urNoRedirect(case: &str) -> Result {
        told(ureq::get(origin("/moved", case)).config().max_redirects(0).build().call()?)
    }

    fn urRefused(case: &str) -> Result {
        told(ureq::get(format!("http://127.0.0.1:9/?case={case}")).call()?)
    }

    fn urTooSlow(case: &str) -> Result {
        told(ureq::get(origin("/slow?times=100", case)).config().timeout_global(Some(Duration::from_millis(500))).build().call()?)
    }

    fn urGivenUp(case: &str) -> Result {
        let mut res = ureq::get(origin("/slow?times=100", case)).call()?;
        let mut one = [0];
        res.body_mut().as_reader().read_exact(&mut one)?;
        Ok(format!("{one:?}"))
    }

    fn urStatusOnly(case: &str) -> Result {
        Ok(ureq::get(origin("/big?kb=2000", case)).call()?.status().to_string())
    }

    fn urClosedByTheServer(case: &str) -> Result {
        told(ureq::get(origin("/boom", case)).call()?)
    }

    fn urReused(case: &str) -> Result {
        let agent = ureq::agent();
        Ok(told(agent.get(origin("/json", case)).call()?)? + &told(agent.post(origin("/echo", case)).send("again")?)?)
    }

    fn urBig(case: &str) -> Result {
        told(ureq::get(origin("/big?kb=300", case)).call()?)
    }
}

pub mod with_hyper {
    use super::*;
    use http_body_util::{BodyExt, Empty, Full};
    use hyper::{body::{Bytes, Incoming}, Request, Response};
    use hyper_util::{client::legacy::Client, rt::{TokioExecutor, TokioIo}};

    cases! {
        async { hyGet hyRefused hyDirect hyDirectHttp2 }
        blocking {}
    }

    async fn told(res: Response<Incoming>) -> Result {
        Ok(format!("{} {}", res.status(), String::from_utf8(res.into_body().collect().await?.to_bytes().to_vec())?))
    }

    async fn hyGet(case: &str) -> Result {
        let client = Client::builder(TokioExecutor::new()).build_http::<Empty<Bytes>>();
        told(client.get(origin("/json", case).parse()?).await?).await
    }

    async fn hyRefused(case: &str) -> Result {
        let client = Client::builder(TokioExecutor::new()).build_http::<Empty<Bytes>>();
        told(client.get(format!("http://127.0.0.1:9/?case={case}").parse()?).await?).await
    }

    /// On a connection that the app has made.
    async fn hyDirect(case: &str) -> Result {
        let host = env::var("ORIGIN")?.replace("http://", "");
        let stream = tokio::net::TcpStream::connect(&host).await?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
        tokio::spawn(connection);
        let req = Request::post(format!("/echo?case={case}")).header("host", host).body(Full::new(Bytes::from("one ü")))?;
        told(sender.send_request(req).await?).await
    }

    async fn hyDirectHttp2(case: &str) -> Result {
        let stream = tokio::net::TcpStream::connect(own("", "").replace("http://", "")).await?;
        let (mut sender, connection) = hyper::client::conn::http2::handshake(TokioExecutor::new(), TokioIo::new(stream)).await?;
        tokio::spawn(connection);
        told(sender.send_request(Request::post(own("/echo", case)).body(Full::new(Bytes::from("one ü")))?).await?).await
    }
}

mod with_http2 {
    use super::*;

    cases! {
        async { rqHttp2 }
        blocking {}
    }

    async fn rqHttp2(case: &str) -> Result {
        let client = reqwest::Client::builder().http2_prior_knowledge().build()?;
        let res = client.post(own("/echo", case)).body("one ü").send().await?;
        Ok(format!("{:?} {} {}", res.version(), res.status(), res.text().await?))
    }
}
pub use with_http2::cases as others;

/// The same as rest::mocks() with ureq.
pub fn mocks() {
    let base = env::var("ORIGIN").unwrap();
    let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
    for (name, url) in [
        ("answer", format!("{base}/answer")),
        ("nowhere", "http://nowhere.test/items".into()),
        ("refuse", format!("{base}/refuse")),
        ("refuse-late", format!("{base}/refuse?late")),
        ("late", format!("{base}/echo?late")),
        ("moved", format!("{base}/gone")),
        ("real", format!("{base}/echo?real")),
    ] {
        let since = Instant::now();
        let result = match agent.post(url).send("sent") {
            Ok(mut res) => format!("{} {:?} {}", res.status().as_u16(), res.headers().get("x-mock").cloned(), res.body_mut().read_to_string().unwrap()),
            Err(error) => error.to_string(),
        };
        println!("ur {name} {} {result}", if since.elapsed() > Duration::from_secs(1) { "late" } else { "in time" });
    }
    let late = agent.get(format!("{base}/json?late")).config().timeout_global(Some(Duration::from_millis(200))).build().call();
    println!("ur too-late {}", matches!(late, Err(ureq::Error::Timeout(_))));
}
