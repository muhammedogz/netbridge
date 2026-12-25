// The names of the cases are those that the tests see.
#![allow(non_snake_case)]

#[path = "../../shared/cases.rs"]
mod cases;
mod clients;
mod contexts;
#[path = "../../shared/grpc.rs"]
mod grpc;
#[path = "../../shared/rest.rs"]
mod rest;

use axum::{body::Body, response::Response};
use futures_util::Stream;

fn streamed(parts: impl Stream<Item = std::io::Result<String>> + Send + 'static) -> Response {
    Response::new(Body::from_stream(parts))
}

#[tokio::main]
async fn main() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    cases::OWN.set(listener.local_addr().unwrap().to_string()).unwrap();
    tokio::spawn(async { axum::serve(listener, cases::router().merge(grpc::router())).await.unwrap() });

    let args: Vec<String> = std::env::args().skip(1).collect();
    match args[0].as_str() {
        "cases" => cases::run(&args[1..], [clients::with_ureq::cases(), clients::with_hyper::cases(), clients::others(), grpc::cases()].concat()).await,
        "mocks" => {
            rest::mocks().await;
            tokio::task::spawn_blocking(clients::mocks).await.unwrap();
        }
        "ends" => rest::ends(&args[1]).await,
        "contexts" => tokio::task::spawn_blocking(contexts::run).await.unwrap().unwrap(),
        "clock" => tokio::task::spawn_blocking(contexts::stopped_clock).await.unwrap().unwrap(),
        "forks" => tokio::task::spawn_blocking(contexts::forks).await.unwrap().unwrap(),
        what => rest::others(what, args.get(1)).await.unwrap(),
    }
}
