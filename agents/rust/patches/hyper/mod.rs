//! Added to hyper by netbridge: what its patched files call, and hyper-util too.
//! `version` has what is only so in hyper 0.14, or only in hyper 1.
#![allow(dead_code, missing_docs, missing_debug_implementations, unreachable_pub, unused_imports)]

mod version;

use crate::body::Buf;
use http::{Extensions, HeaderMap, Method, Request, Response, StatusCode, Uri, Version};
use http_body::Body;
pub use tokio::__netbridge_agent as netbridge_agent;
pub(crate) use version::*;

use netbridge_agent::{latin1, Action, Answer, Call, Carried, Context, Guard, Offload, Outgoing, Shape, Watch};
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{self, Poll};
use std::time::{Duration, Instant};

/// Goes along with a request, to the place that writes its body. That is the task of a
/// connection, which may be there for another request of the app's server than this call.
#[derive(Clone)]
pub(crate) struct Ticket(pub(crate) Call, Context);

/// The same for the response that the app's server gives.
#[derive(Clone)]
pub(crate) struct Reply(pub(crate) Call);

fn pairs(headers: &HeaderMap) -> Vec<(String, String)> {
    headers.iter().map(|(name, value)| (name.as_str().to_string(), latin1(value.as_bytes()))).collect()
}

fn describe(error: &(dyn std::error::Error + 'static)) -> String {
    let mut text = error.to_string();
    let mut next = error.source();
    for _ in 0..10 {
        let Some(error) = next else { break };
        let more = error.to_string();
        if !text.ends_with(&more) {
            text = format!("{}: {}", text, more);
        }
        next = error.source();
    }
    text
}

fn url_of(uri: &Uri, headers: &HeaderMap) -> String {
    if uri.authority().is_some() {
        return uri.to_string();
    }
    let host = headers.get(http::header::HOST).map(|host| latin1(host.as_bytes())).unwrap_or_default();
    format!("http://{}{}", host, uri)
}

fn is_grpc(headers: &HeaderMap) -> bool {
    headers.get(http::header::CONTENT_TYPE).map_or(false, |kind| kind.as_bytes().starts_with(b"application/grpc"))
}

fn outgoing<B>(req: &Request<B>, http2: bool) -> Option<Outgoing> {
    // A CONNECT is about the way to the server. What goes through it is a call of its own.
    if req.method() == Method::CONNECT {
        return None;
    }
    let mut call = Outgoing::new(req.method().as_str(), || url_of(req.uri(), req.headers()), || pairs(req.headers()))?;
    if http2 {
        call = call.http2();
    }
    if is_grpc(req.headers()) {
        let both = Shape { request_stream: true, response_stream: true };
        call = call.grpc(req.extensions().get::<Carried>().map_or(both, |carried| carried.shape));
    }
    Some(call)
}

// ===== a call through hyper-util =====

/// Sends a request, and tells of it. `refused` makes the error for a server that can't be reached.
pub fn send<B, E, F>(mut req: Request<B>, send: impl FnOnce(Request<B>) -> F, refused: impl FnOnce(io::Error) -> E) -> impl Future<Output = Result<Response<Incoming>, E>>
where
    B: Body,
    E: std::error::Error + 'static,
    F: Future<Output = Result<Response<Incoming>, E>>,
{
    let out = outgoing(&req, false);
    let context = out.as_ref().and_then(|_| netbridge_agent::request());
    async move {
        let Some(out) = out else { return send(req).await };
        out.rules().await;
        let call = out.start();
        let mut watch = call.watch();
        match call.action() {
            Action::Go => {}
            Action::Fail(error) => {
                if let Some(delay) = call.delayed() {
                    delay.await;
                }
                call.fail(|| describe(&error));
                return Err(refused(error));
            }
            Action::Answer => {
                let method = req.method().clone();
                read_all(&call, req.into_body()).await;
                let answer = call.answer().await;
                watch.done();
                return match mocked(&call, &method, answer) {
                    Ok(res) => Ok(res),
                    Err(error) => {
                        call.fail(|| describe(&error));
                        Err(refused(error))
                    }
                };
            }
        }
        req.extensions_mut().insert(Ticket(call.clone(), context));
        let result = send(req).await;
        if let Some(delay) = call.delayed() {
            delay.await;
        }
        watch.done();
        finished(&call, result)
    }
}

fn finished<E: std::error::Error + 'static>(call: &Call, result: Result<Response<Incoming>, E>) -> Result<Response<Incoming>, E> {
    match result {
        Ok(mut res) => {
            answered(call, &mut res);
            Ok(res)
        }
        Err(error) => {
            call.fail(|| describe(&error));
            Err(error)
        }
    }
}

fn answered(call: &Call, res: &mut Response<Incoming>) {
    let status = res.status();
    let reason = reason_of(res.extensions()).unwrap_or_else(|| status.canonical_reason().unwrap_or("").to_string());
    call.response(status.as_u16(), &reason, || pairs(res.headers()), res.version() == Version::HTTP_2);
    if res.body().is_end_stream() {
        // An error that a gRPC server has at once is all in the headers.
        call.end(false);
    } else {
        res.body_mut().nb = Some(Box::new(Tee::new(call.clone())));
    }
}

/// The rest of the request, for a call that doesn't go to the backend. It may have no end, so there is one here.
async fn read_all<B: Body>(call: &Call, body: B) {
    let until = Instant::now() + Duration::from_secs(2);
    let mut body = Box::pin(body);
    let mut late = None;
    std::future::poll_fn(|cx| loop {
        match poll_piece(call, body.as_mut(), cx) {
            Poll::Ready(true) if Instant::now() < until => {}
            Poll::Ready(_) => return Poll::Ready(()),
            // The clock of a test may stand still, and then this would hold up who makes the body.
            Poll::Pending if netbridge_agent::is_paused() => return Poll::Pending,
            Poll::Pending => return Pin::new(late.get_or_insert_with(|| Offload::sleep(until))).poll(cx),
        }
    })
    .await
}

/// As much of it as is there without waiting.
fn read_ready<B: Body>(call: &Call, body: B) {
    struct Nobody;
    impl task::Wake for Nobody {
        fn wake(self: Arc<Self>) {}
    }
    let mut body = Box::pin(body);
    let waker = Arc::new(Nobody).into();
    let mut cx = task::Context::from_waker(&waker);
    for _ in 0..10_000 {
        if !matches!(poll_piece(call, body.as_mut(), &mut cx), Poll::Ready(true)) {
            return;
        }
    }
}

pub(crate) fn request_piece(call: &Call, mut data: impl Buf) {
    while data.has_remaining() {
        let part = data.chunk();
        let size = part.len();
        call.request_body(part);
        data.advance(size);
    }
}

fn mocked(call: &Call, method: &Method, answer: Option<Answer>) -> io::Result<Response<Incoming>> {
    let Some(Answer { status, reason, headers, mut body }) = answer else {
        return Err(io::Error::new(io::ErrorKind::ConnectionRefused, "netbridge has no answer for this mock rule"));
    };
    if method == Method::HEAD || matches!(status, 100..=199 | 204 | 304) {
        body.clear(); // HTTP has none there
    }
    call.response(status, &reason, || headers.iter().map(|(name, value)| (name.clone(), latin1(value))).collect(), false);
    call.response_body(&body);
    call.end(false);
    let mut res = Response::new(whole(body));
    *res.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    for (name, value) in headers {
        if let (Ok(name), Ok(value)) = (http::HeaderName::from_bytes(name.as_bytes()), http::HeaderValue::from_bytes(&value)) {
            res.headers_mut().append(name, value);
        }
    }
    Ok(res)
}

// ===== a call that is made on a connection =====

/// The call of a request that the app, or tonic, sends on a connection of its own. It has to go out at once.
pub(crate) fn direct<B>(req: &mut Request<B>, http2: bool) -> Option<Call> {
    if req.extensions().get::<Ticket>().is_some() {
        return None; // send() looks after it
    }
    let carried = req.extensions_mut().remove::<Carried>();
    let _guard = carried.as_ref().map(|carried| netbridge_agent::enter(carried.context()));
    let begun = carried.as_ref().and_then(|carried| carried.call());
    let call = match begun {
        Some(call) => call,
        None => {
            let out = outgoing(req, http2)?;
            let out = match &carried {
                Some(carried) if is_grpc(req.headers()) => out.grpc(carried.shape),
                _ => out,
            };
            if !is_grpc(req.headers()) {
                out.wait_for_rules();
            }
            let call = out.start();
            if let Some(carried) = &carried {
                carried.begun(&call);
            }
            call
        }
    };
    if let Action::Go = call.action() {
        req.extensions_mut().insert(Ticket(call.clone(), netbridge_agent::request()));
    }
    Some(call)
}

/// The call, if a mock rule keeps it from the backend.
pub(crate) fn diverted_by(call: &Option<Call>) -> Option<Call> {
    call.clone().filter(|call| !matches!(call.action(), Action::Go))
}

/// Has a mock rule answer in place of the connection. The app may send the future to
/// another thread even if it can't do that with the body, so this doesn't keep the body.
pub(crate) fn divert<B: Body>(call: Call, req: Request<B>) -> impl Future<Output = crate::Result<Response<Incoming>>> {
    let method = req.method().clone();
    if let Action::Answer = call.action() {
        read_ready(&call, req.into_body());
    }
    diverted(call, method)
}

async fn diverted(call: Call, method: Method) -> crate::Result<Response<Incoming>> {
    let mut watch = call.watch();
    let result = if let Action::Fail(error) = call.action() {
        if let Some(delay) = call.delayed() {
            delay.await;
        }
        Err(error)
    } else {
        mocked(&call, &method, call.answer().await)
    };
    watch.done();
    result.map_err(|error| {
        call.fail(|| describe(&error));
        crate::Error::new_io(error)
    })
}

/// Tells how that call went. `error` finds the reason in what the app gets.
pub(crate) async fn watched<E>(call: Option<Call>, sent: impl Future<Output = Result<Response<Incoming>, E>>, error: impl FnOnce(&E) -> &crate::Error) -> Result<Response<Incoming>, E> {
    let Some(call) = call else { return sent.await };
    let mut watch = call.watch();
    let result = sent.await;
    if let Some(delay) = call.delayed() {
        delay.await;
    }
    watch.done();
    match result {
        Ok(mut res) => {
            answered(&call, &mut res);
            Ok(res)
        }
        Err(e) => {
            call.fail(|| describe(error(&e)));
            Err(e)
        }
    }
}

// ===== bodies =====

/// Follows a body that hyper writes: that of a call, or that of a response of the app's server.
#[derive(Default)]
pub(crate) struct Sending {
    call: Option<Call>,
    reply: Option<Watch>,
    context: Context,
}

impl Sending {
    pub(crate) fn new(extensions: &mut Extensions) -> Sending {
        if !netbridge_agent::is_active() {
            return Sending::default();
        }
        let reply = extensions.remove::<Reply>();
        let (call, context) = extensions.remove::<Ticket>().map_or((None, None), |ticket| (Some(ticket.0), ticket.1));
        Sending {
            call,
            context: reply.as_ref().map_or(context, |reply| reply.0.context()),
            reply: reply.map(|reply| reply.0.watch_reply()),
        }
    }

    /// The headers of the request, with the ones that hyper adds.
    pub(crate) fn head(&self, headers: &HeaderMap, size: Option<Option<u64>>) {
        let Some(call) = &self.call else { return };
        call.request_headers(|| {
            let mut all = pairs(headers);
            let has = |name| headers.contains_key(name);
            if !has(http::header::CONTENT_LENGTH) && !has(http::header::TRANSFER_ENCODING) {
                match size {
                    Some(Some(size)) => all.push(("content-length".into(), size.to_string())),
                    Some(None) => all.push(("transfer-encoding".into(), "chunked".into())),
                    None => {}
                }
            }
            all
        });
    }

    /// What the app does while its body is read belongs to the request.
    pub(crate) fn enter(&self) -> Guard {
        netbridge_agent::enter(&self.context)
    }

    pub(crate) fn data<D: Buf>(&self, data: &D) {
        if let Some(call) = &self.call {
            call.request_part(data.chunk(), data.remaining());
        }
    }

    pub(crate) fn trailers(&self, trailers: &HeaderMap) {
        if let Some(call) = self.reply.as_ref().and_then(Watch::call) {
            call.trailers(|| pairs(trailers));
        }
    }

    /// All of the body is written.
    pub(crate) fn end(&mut self) {
        self.call = None;
        if let Some(mut reply) = self.reply.take() {
            if let Some(call) = reply.call() {
                call.end(false);
            }
            reply.done();
        }
    }
}

// ===== requests that the app's server gets =====

/// A request that the app works on.
#[derive(Default)]
pub(crate) struct Serving {
    context: Context,
    watch: Option<Watch>,
}

impl Serving {
    pub(crate) fn new<B>(req: &Request<B>) -> Serving {
        if !netbridge_agent::is_active() || req.method() == Method::CONNECT {
            return Serving::default();
        }
        let call = Call::inbound(req.method().as_str(), || url_of(req.uri(), req.headers()), || pairs(req.headers()), req.version() == Version::HTTP_2);
        Serving { context: call.as_ref().and_then(Call::context), watch: call.map(|call| call.watch_reply()) }
    }

    /// What the app does in here belongs to the request.
    pub(crate) fn enter(&self) -> Guard {
        netbridge_agent::enter(&self.context)
    }

    pub(crate) fn context(&self) -> Context {
        self.context.clone()
    }

    /// The app has a response. It goes on to who writes its body.
    pub(crate) fn replied(&mut self, status: StatusCode, headers: &HeaderMap, extensions: &mut Extensions) {
        if let Some(mut watch) = self.watch.take() {
            if let Some(call) = watch.call() {
                call.response(status.as_u16(), status.canonical_reason().unwrap_or(""), || pairs(headers), false);
                extensions.insert(Reply(call.clone()));
            }
            watch.done();
        }
        self.context = None;
    }
}

/// A future of this is as good as hyper's own: it may go to any thread, and be shared.
pub(crate) struct Followed(Mutex<Pin<Box<dyn Future<Output = crate::Result<Response<Incoming>>> + Send>>>);

impl Followed {
    pub(crate) fn new(future: impl Future<Output = crate::Result<Response<Incoming>>> + Send + 'static) -> Followed {
        Followed(Mutex::new(Box::pin(future)))
    }

    pub(crate) fn poll(&mut self, cx: &mut task::Context<'_>) -> Poll<crate::Result<Response<Incoming>>> {
        self.0.get_mut().unwrap_or_else(|poisoned| poisoned.into_inner()).as_mut().poll(cx)
    }
}

/// What is kept across an await must not take that from hyper's futures.
fn _shared() {
    fn is<T: Send + Sync + Unpin>() {}
    is::<Call>();
    is::<Watch>();
    is::<Tee>();
    is::<netbridge_agent::Offload<Option<Answer>>>();
    is::<netbridge_agent::Offload<()>>();
}
