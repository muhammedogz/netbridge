//! A gRPC service and its client, without protoc: every message is one text, as field 1.
use crate::cases::{cases, origin, own, Result};
use axum::{body::Body, http, response::IntoResponse, routing::post, Router};
use bytes::{Buf, BufMut};
use futures_util::{stream, StreamExt};
use std::time::Duration;
use tonic::{
    codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder, Streaming},
    codegen::http::uri::PathAndQuery,
    transport::Channel,
    Request, Response, Status,
};

#[derive(Clone, Copy, Default)]
pub struct Texts;

impl Codec for Texts {
    type Encode = String;
    type Decode = String;
    type Encoder = Texts;
    type Decoder = Texts;
    fn encoder(&mut self) -> Texts {
        Texts
    }
    fn decoder(&mut self) -> Texts {
        Texts
    }
}

impl Encoder for Texts {
    type Item = String;
    type Error = Status;
    fn encode(&mut self, item: String, buf: &mut EncodeBuf<'_>) -> std::result::Result<(), Status> {
        buf.put_slice(&[10, item.len() as u8]);
        buf.put_slice(item.as_bytes());
        Ok(())
    }
}

impl Decoder for Texts {
    type Item = String;
    type Error = Status;
    fn decode(&mut self, buf: &mut DecodeBuf<'_>) -> std::result::Result<Option<String>, Status> {
        let all = buf.copy_to_bytes(buf.remaining());
        Ok(Some(String::from_utf8_lossy(all.get(2..).unwrap_or(&[])).into_owned()))
    }
}

const ECHO: &str = "/shop.v1.Shop/Echo";
const CHAT: &str = "/shop.v1.Shop/Chat";

type Answers = stream::BoxStream<'static, std::result::Result<String, Status>>;

async fn echo(req: Request<String>) -> std::result::Result<Response<String>, Status> {
    let case = req.metadata().get("x-case").and_then(|case| case.to_str().ok()).unwrap_or("none").to_string();
    let text = req.into_inner();
    let inner = reqwest::get(origin("/json", &format!("in-{case}"))).await.map_err(|error| Status::unknown(error.to_string()))?;
    match text.as_str() {
        "none" => Err(Status::not_found("no such thing: ü")),
        "late" => {
            tokio::time::sleep(Duration::from_secs(20)).await;
            Err(Status::unknown("too late"))
        }
        _ => {
            let mut res = Response::new(format!("{text} {}", inner.status().as_u16()));
            res.metadata_mut().insert("x-server", "one".parse().unwrap());
            Ok(res)
        }
    }
}

async fn chat(req: Request<Streaming<String>>) -> std::result::Result<Response<Answers>, Status> {
    let answers = req.into_inner().map(|text| text.map(|text| format!("re: {text}")));
    Ok(Response::new(answers.boxed()))
}

pub fn router() -> Router {
    let unary = |req: http::Request<Body>| async { tonic::server::Grpc::new(Texts).unary(tower::service_fn(echo), req).await.into_response() };
    let both = |req: http::Request<Body>| async { tonic::server::Grpc::new(Texts).streaming(tower::service_fn(chat), req).await.into_response() };
    Router::new().route(ECHO, post(unary)).route(CHAT, post(both))
}

cases! {
    async { grpcUnary grpcNotFound grpcStreams grpcGivenUp grpcTooLate grpcRefused grpcCancelled }
    blocking {}
}

async fn client() -> Result<tonic::client::Grpc<Channel>> {
    let mut grpc = tonic::client::Grpc::new(Channel::from_shared(own("", ""))?.connect_lazy());
    grpc.ready().await?;
    Ok(grpc)
}

fn asking<T>(case: &str, message: T) -> Request<T> {
    let mut req = Request::new(message);
    req.metadata_mut().insert("x-case", case.parse().unwrap());
    req
}

fn told(result: std::result::Result<Response<String>, Status>) -> Result {
    Ok(match result {
        Ok(res) => format!("{} {:?}", res.get_ref(), res.metadata().get("x-server")),
        Err(status) => format!("{:?} {}", status.code(), status.message()),
    })
}

async fn grpcUnary(case: &str) -> Result {
    told(client().await?.unary(asking(case, "seven".to_string()), PathAndQuery::from_static(ECHO), Texts).await)
}

async fn grpcNotFound(case: &str) -> Result {
    told(client().await?.unary(asking(case, "none".to_string()), PathAndQuery::from_static(ECHO), Texts).await)
}

async fn grpcStreams(case: &str) -> Result {
    let texts = stream::iter(["one", "two"].map(String::from));
    let answers = client().await?.streaming(asking(case, texts), PathAndQuery::from_static(CHAT), Texts).await?.into_inner();
    Ok(format!("{:?}", answers.map(|text| text.unwrap()).collect::<Vec<_>>().await))
}

async fn grpcGivenUp(case: &str) -> Result {
    let texts = stream::iter(["one".to_string()]).chain(stream::pending());
    let mut answers = client().await?.streaming(asking(case, texts), PathAndQuery::from_static(CHAT), Texts).await?.into_inner();
    Ok(format!("{:?}", answers.next().await.unwrap()?))
}

async fn grpcTooLate(case: &str) -> Result {
    let mut req = asking(case, "late".to_string());
    req.set_timeout(Duration::from_millis(300));
    let result = client().await?.unary(req, PathAndQuery::from_static(ECHO), Texts).await;
    Ok(format!("over in time: {}", result.is_ok()))
}

async fn grpcRefused(case: &str) -> Result {
    let mut grpc = tonic::client::Grpc::new(Channel::from_static("http://127.0.0.1:9").connect_lazy());
    grpc.ready().await?;
    let status = grpc.unary(asking(case, "seven".to_string()), PathAndQuery::from_static(ECHO), Texts).await.unwrap_err();
    Ok(format!("{:?}", status.code()))
}

async fn grpcCancelled(case: &str) -> Result {
    let mut grpc = client().await?;
    let call = grpc.unary(asking(case, "late".to_string()), PathAndQuery::from_static(ECHO), Texts);
    Ok(format!("over in time: {}", tokio::time::timeout(Duration::from_millis(300), call).await.is_ok()))
}
