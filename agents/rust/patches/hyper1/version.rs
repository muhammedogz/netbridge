//! What the bodies of hyper 1 are like.

use super::{describe, pairs, request_piece};
pub use crate::body::Incoming;
use crate::body::{Bytes, Frame};
use http::Extensions;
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
    body.poll_frame(cx).map(|frame| match frame {
        Some(Ok(frame)) => {
            if let Ok(data) = frame.into_data() {
                request_piece(call, data);
            }
            true
        }
        _ => false,
    })
}

/// A body that has all of this.
pub(super) fn whole(body: Vec<u8>) -> Incoming {
    let mut incoming = Incoming::empty();
    if !body.is_empty() {
        incoming.nb = Some(Box::new(Tee { call: None, has_all: false, given: Some(Bytes::from(body)) }));
    }
    incoming
}

/// What is with a body that the app reads.
pub(crate) struct Tee {
    call: Option<Call>,
    has_all: bool,
    /// The whole body, if it is that of a mock rule.
    given: Option<Bytes>,
}

impl Tee {
    pub(super) fn new(call: Call) -> Tee {
        Tee { call: Some(call), has_all: false, given: None }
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

type Polled = Poll<Option<Result<Frame<Bytes>, crate::Error>>>;

pub(crate) fn poll_given(tee: &mut Option<Box<Tee>>) -> Option<Polled> {
    let given = tee.as_mut()?.given.take()?;
    Some(Poll::Ready(Some(Ok(Frame::data(given)))))
}

pub(crate) fn given(tee: &Option<Box<Tee>>) -> Option<u64> {
    tee.as_ref()?.given.as_ref().map(|bytes| bytes.len() as u64)
}

pub(crate) fn polled(body: &mut Incoming, polled: &Polled, is_end: bool) {
    let Some(tee) = &mut body.nb else { return };
    let Some(call) = tee.call.clone() else { return };
    match polled {
        Poll::Pending => {}
        Poll::Ready(Some(Ok(frame))) => {
            if let Some(data) = frame.data_ref() {
                call.response_body(data);
                // Clients may not ask again after the last of it. gRPC still has its trailers.
                if is_end {
                    tee.end(false);
                }
            } else if let Some(trailers) = frame.trailers_ref() {
                call.trailers(|| pairs(trailers));
                tee.end(false);
            }
            tee.has_all = is_end;
        }
        Poll::Ready(Some(Err(error))) => {
            call.fail(|| describe(error));
            tee.end(false);
        }
        Poll::Ready(None) => tee.end(false),
    }
}
