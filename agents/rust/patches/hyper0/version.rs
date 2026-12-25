//! What the bodies of hyper 0.14 are like.

use super::{describe, pairs, request_piece};
pub use crate::Body as Incoming;
use crate::body::Bytes;
use http::{Extensions, HeaderMap};
use http_body::Body;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::__netbridge_agent::{latin1, Call};

#[cfg(any(feature = "http1", feature = "ffi"))]
pub(super) fn reason_of(extensions: &Extensions) -> Option<String> {
    extensions.get::<crate::ext::ReasonPhrase>().map(|reason| latin1(reason.as_bytes()))
}

#[cfg(not(any(feature = "http1", feature = "ffi")))]
pub(super) fn reason_of(_: &Extensions) -> Option<String> {
    None
}

/// Tells of the next piece of a request. False if that was all.
pub(super) fn poll_piece<B: Body>(call: &Call, body: Pin<&mut B>, cx: &mut Context<'_>) -> Poll<bool> {
    body.poll_data(cx).map(|data| match data {
        Some(Ok(data)) => {
            request_piece(call, data);
            true
        }
        _ => false,
    })
}

/// A body that has all of this.
pub(super) fn whole(body: Vec<u8>) -> Incoming {
    if body.is_empty() { Incoming::empty() } else { Incoming::from(body) }
}

/// What is with a body that the app reads.
pub(crate) struct Tee {
    call: Option<Call>,
    has_all: bool,
}

impl Tee {
    pub(super) fn new(call: Call) -> Tee {
        Tee { call: Some(call), has_all: false }
    }

    fn end(&mut self, cancelled: bool) {
        if let Some(call) = self.call.take() {
            call.end(cancelled);
        }
    }
}

impl Drop for Tee {
    fn drop(&mut self) {
        self.end(!self.has_all);
    }
}

pub(crate) fn polled(body: &mut Incoming, polled: &Poll<Option<Result<Bytes, crate::Error>>>, is_end: bool) {
    let Some(tee) = &mut body.nb else { return };
    let Some(call) = tee.call.clone() else { return };
    match polled {
        Poll::Pending => {}
        Poll::Ready(Some(Ok(data))) => {
            call.response_body(data);
            // Clients may not ask again after the last of it.
            if is_end {
                tee.end(false);
            }
        }
        Poll::Ready(Some(Err(error))) => {
            call.fail(|| describe(error));
            tee.end(false);
        }
        // gRPC still has its trailers. Others may not ask for them.
        Poll::Ready(None) if call.is_grpc() => tee.has_all = true,
        Poll::Ready(None) => tee.end(false),
    }
}

pub(crate) fn polled_trailers(body: &mut Incoming, polled: &Poll<Result<Option<HeaderMap>, crate::Error>>) {
    let Some(tee) = &mut body.nb else { return };
    let Some(call) = tee.call.clone() else { return };
    match polled {
        Poll::Pending => return,
        Poll::Ready(Ok(Some(trailers))) => call.trailers(|| pairs(trailers)),
        Poll::Ready(Ok(None)) => {}
        Poll::Ready(Err(error)) => call.fail(|| describe(error)),
    }
    tee.end(false);
}
