//! Added to actix-http 3 by netbridge: what its patched files call.
#![allow(dead_code, missing_docs)]

use crate::{HttpMessage, Request, Response};
use std::future::Future;
use std::pin::Pin;
use std::task::{self, Poll};
use tokio::__netbridge_agent::{enter, latin1, Call, Watch};

pin_project_lite::pin_project! {
    /// What the app does for a request. What it calls in there belongs to that.
    pub(crate) struct Served<F> {
        #[pin]
        future: F,
        call: Option<Call>,
        watch: Option<Watch>,
    }
}

fn pairs<'a>(headers: impl Iterator<Item = (&'a http::header::HeaderName, &'a http::header::HeaderValue)>) -> Vec<(String, String)> {
    headers.map(|(name, value)| (name.as_str().to_string(), latin1(value.as_bytes()))).collect()
}

fn url_of<P>(req: &Request<P>) -> String {
    if req.uri().authority().is_some() {
        return req.uri().to_string();
    }
    let host = req.headers().get(http::header::HOST).map(|host| latin1(host.as_bytes())).unwrap_or_default();
    format!("http://{}{}", host, req.uri())
}

pub(crate) fn serve<P, F>(req: Request<P>, service: impl FnOnce(Request<P>) -> F) -> Served<F> {
    let call = if req.method() == http::Method::CONNECT {
        None
    } else {
        Call::inbound(req.method().as_str(), || url_of(&req), || pairs(req.headers().iter()), req.version() == http::Version::HTTP_2)
    };
    let context = call.as_ref().and_then(Call::context);
    let _guard = enter(&context);
    Served { future: service(req), watch: call.as_ref().map(Call::watch_reply), call }
}

impl<F> Served<F> {
    pub(crate) fn call(&self) -> Option<Call> {
        self.call.clone()
    }
}

impl<F, T, E> Future for Served<F>
where
    F: Future<Output = Result<T, E>>,
{
    type Output = Result<T, E>;

    fn poll(self: Pin<&mut Self>, cx: &mut task::Context<'_>) -> Poll<Self::Output> {
        let this = self.project();
        let context = this.call.as_ref().and_then(Call::context);
        let _guard = enter(&context);
        let result = this.future.poll(cx);
        if let Poll::Ready(result) = &result {
            if let Some(mut watch) = this.watch.take() {
                if let (Err(_), Some(call)) = (result, watch.call()) {
                    call.fail(|| "the service failed".to_string());
                }
                watch.done();
            }
        }
        result
    }
}

/// The app has a response.
pub(crate) fn replied<B>(call: &Option<Call>, res: Response<B>) -> Response<B> {
    if let Some(call) = call {
        let status = res.status();
        call.response(status.as_u16(), status.canonical_reason().unwrap_or(""), || pairs(res.headers().iter()), false);
        call.end(false);
    }
    res
}
