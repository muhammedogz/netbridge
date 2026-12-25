// The names of the cases are those that the tests see.
#![allow(non_snake_case)]

#[path = "../../shared/cases.rs"]
mod cases;
#[path = "../../shared/grpc.rs"]
mod grpc;
#[path = "../../shared/rest.rs"]
mod rest;
mod unseen;

use axum::{body::StreamBody, response::{IntoResponse, Response}};
use futures_util::Stream;

fn streamed(parts: impl Stream<Item = std::io::Result<String>> + Send + 'static) -> Response {
    StreamBody::new(parts).into_response()
}

mod with_hyper {
    use crate::cases::{cases, origin, own, Result};
    use hyper::{client::conn, Body, Client, Request, Response};

    cases! {
        async { hyGet hyRefused hyDirect hyDirectHttp2 }
        blocking {}
    }

    async fn told(res: Response<Body>) -> Result {
        Ok(format!("{} {}", res.status(), String::from_utf8(hyper::body::to_bytes(res.into_body()).await?.to_vec())?))
    }

    async fn hyGet(case: &str) -> Result {
        told(Client::new().get(origin("/json", case).parse()?).await?).await
    }

    async fn hyRefused(case: &str) -> Result {
        told(Client::new().get(format!("http://127.0.0.1:9/?case={case}").parse()?).await?).await
    }

    /// On a connection that the app has made.
    async fn hyDirect(case: &str) -> Result {
        let host = std::env::var("ORIGIN")?.replace("http://", "");
        let (mut sender, connection) = conn::handshake(tokio::net::TcpStream::connect(&host).await?).await?;
        tokio::spawn(connection);
        let req = Request::post(format!("/echo?case={case}")).header("host", host).body(Body::from("one ü"))?;
        told(sender.send_request(req).await?).await
    }

    async fn hyDirectHttp2(case: &str) -> Result {
        let stream = tokio::net::TcpStream::connect(own("", "").replace("http://", "")).await?;
        let (mut sender, connection) = conn::Builder::new().http2_only(true).handshake(stream).await?;
        tokio::spawn(connection);
        told(sender.send_request(Request::post(own("/echo", case)).body(Body::from("one ü"))?).await?).await
    }
}

#[tokio::main]
async fn main() {
    let server = axum::Server::bind(&"127.0.0.1:0".parse().unwrap()).serve(cases::router().merge(grpc::router()).into_make_service());
    cases::OWN.set(server.local_addr().to_string()).unwrap();
    tokio::spawn(async { server.await.unwrap() });

    let args: Vec<String> = std::env::args().skip(1).collect();
    match args[0].as_str() {
        "cases" => cases::run(&args[1..], [with_hyper::cases(), grpc::cases()].concat()).await,
        "mocks" => rest::mocks().await,
        "ends" => rest::ends(&args[1]).await,
        "unseen" => std::thread::spawn(unseen::run).join().unwrap().unwrap(),
        what => rest::others(what, args.get(1)).await.unwrap(),
    }
}
