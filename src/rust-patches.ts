/**
 * The changes that netbridge makes to the crates that make and take HTTP
 * requests, when cargo compiles them. Each is found by the code around it, so
 * that it fits the versions in use. If any of a crate isn't there, that crate
 * stays as it is.
 *
 * No change adds a line: the ones in a panic or a backtrace stay right.
 */
export interface Edit {
  find: RegExp;
  to: string | ((found: string) => string);
  /** How often it has to be there, if not once. */
  times?: 'any' | 'some' | number;
}

export interface Patch {
  /** The versions it is for. */
  versions: RegExp;
  /** What to change in each file. A file may be missing if `optional` names it. */
  files: Record<string, Edit[]>;
  optional?: string[];
  /** What is added to the crate's `src`: folders, each with what is in some of agents/rust. */
  added?: Record<string, string[]>;
}

const NB = 'crate::__netbridge';

const HYPER_SEND = (http2: boolean): Edit[] => [
  // The two ways to send a request differ in what they return with an error.
  {
    find: /let sent = self\.dispatch\.send\(req\);(\s+)async move \{([\s\S]*?\n {8}\})\n {4}\}/,
    to:
      `let mut req = req; let nb = ${NB}::direct(&mut req, ${http2}); ` +
      `let (sent, diverted) = match ${NB}::diverted_by(&nb) { Some(call) => (None, Some(${NB}::divert(call, req))), None => (Some(self.dispatch.send(req)), None) };$1` +
      `async move { if let Some(diverted) = diverted { return diverted.await; } ` +
      `let Some(sent) = sent else { return Err(crate::Error::new_canceled()) }; ` +
      `${NB}::watched(nb, async move {$2, |error| error).await }\n    }`,
  },
  {
    find: /let sent = self\.dispatch\.try_send\(req\);(\s+)async move \{([\s\S]*?\n {8}\})\n {4}\}/,
    to:
      `let mut req = req; let nb = ${NB}::direct(&mut req, ${http2}); ` +
      `let (sent, diverted) = match ${NB}::diverted_by(&nb) { Some(call) => (None, Some(${NB}::divert(call, req))), None => (Some(self.dispatch.try_send(req)), None) };$1` +
      `async move { if let Some(diverted) = diverted { return diverted.await.map_err(|error| TrySendError { error, message: None }); } ` +
      `let Some(sent) = sent else { return Err(TrySendError { error: crate::Error::new_canceled(), message: None }) }; ` +
      `${NB}::watched(nb, async move {$2, |error| &error.error).await }\n    }`,
    times: 'any',
  },
];

/** Requests and responses of HTTP/1.1, those of the app and those of its server. */
const HYPER_H1: Edit[] = [
  { find: /is_closing: bool,/, to: `$& nb: ${NB}::Sending,` },
  { find: /is_closing: false,/, to: `$& nb: ${NB}::Sending::default(),` },
  // The head of a request or a response, and then its body.
  { find: /let \(head, (mut body|body)\) = msg\.map_err\(crate::Error::new_user_service\)\?;/, to: `let (mut head, $1) = msg.map_err(crate::Error::new_user_service)?; self.nb = ${NB}::Sending::new(&mut head.extensions);` },
  { find: /self\.conn\.write_head\(head, body_type\);/, to: 'self.nb.head(&head.headers, body_type.as_ref().map(|kind| if let BodyLength::Known(size) = kind { Some(*size) } else { None })); if body_type.is_none() { self.nb.end(); } $&' },
  { find: /let item = ready!\(body\.as_mut\(\)\.poll_(frame|data)\(cx\)\);/, to: 'let item = { let _guard = self.nb.enter(); ready!(body.as_mut().poll_$1(cx)) };' },
  { find: /let eos = body\.is_end_stream\(\);/, to: 'self.nb.data(&chunk); $& if eos { self.nb.end(); }' },
  { find: /\} else \{(\s+)\*clear_body = true;(\s+)self\.conn\.end_body\(\)\?;/, to: '} else {$1*clear_body = true; self.nb.end();$2self.conn.end_body()?;' },
  { find: /\*clear_body = true;(\s+)continue;/, to: '*clear_body = true; self.nb.end();$1continue;' },
  // The app's server.
  { find: /in_flight: Pin<Box<Option<S::Future>>>,/, to: `$& nb: ${NB}::Serving,` },
  { find: /in_flight: Box::pin\(None\),/, to: `$& nb: ${NB}::Serving::default(),` },
  { find: /let ret = if let Some\((ref mut fut|fut)\) =/, to: 'let nb = this.nb.context(); $&' },
  { find: /let resp = ready!\(fut\.as_mut\(\)\.poll\(cx\)\?\);(\s+)let \(parts, body\) = resp\.into_parts\(\);/, to: 'let resp = { let _guard = crate::__netbridge::netbridge_agent::enter(&nb); ready!(fut.as_mut().poll(cx)?) };$1let (mut parts, body) = resp.into_parts(); this.nb.replied(parts.status, &parts.headers, &mut parts.extensions);' },
  { find: /let fut = self\.service\.call\(req\);/, to: `self.nb = ${NB}::Serving::new(&req); let nb = self.nb.context(); let fut = { let _guard = crate::__netbridge::netbridge_agent::enter(&nb); self.service.call(req) };` },
];

/** The same for HTTP/2: here their bodies, and below what comes before them. */
const HYPER_H2: Edit[] = [
  { find: /body_tx: SendStream<SendBuf<S::Data>>,/, to: `$& nb: ${NB}::Sending,` },
  { find: /body_tx: tx,/, to: `$& nb: ${NB}::Sending::default(),` },
  { find: /impl<S> PipeToSendStream<S>\s+where\s+S: (?:Body|HttpBody),\s+\{/, to: `$& fn followed(mut self, nb: ${NB}::Sending) -> Self { self.nb = nb; self }` },
  { find: /let is_eos = me\.stream\.is_end_stream\(\);(?!\s+if is_eos \{\s+return Poll::Ready\(me\.body_tx)/, to: 'me.nb.data(&chunk); $& if is_eos { me.nb.end(); }' },
  { find: /return Poll::Ready\(me\.body_tx\.send_eos_frame\(\)\);/, to: 'me.nb.end(); $&', times: 'some' },
];

const HYPER_H2_CLIENT: Edit[] = [
  // Older ones send the body right there, and have no FutCtx.
  { find: /struct FutCtx<B>\s+where\s+B: (?:Body|HttpBody),\s+\{/, to: `$& nb: ${NB}::Sending,`, times: 'any' },
  { find: /let f = FutCtx \{/, to: '$& nb,', times: 'any' },
  { find: /let \(head, body\) = req\.into_parts\(\);/, to: `let (mut head, body) = req.into_parts(); let nb = ${NB}::Sending::new(&mut head.extensions);` },
  { find: /let is_connect = req\.method\(\) == Method::CONNECT;/, to: 'nb.head(req.headers(), None); $&' },
  { find: /PipeToSendStream::new\((f\.|)body, (?:f\.)?body_tx\)/, to: '$&.followed($1nb)' },
];

const HYPER_H2_SERVER: Edit[] = [
  { find: /reply: SendResponse<SendBuf<B::Data>>,/, to: `$& nb: ${NB}::Serving,` },
  { find: /reply: respond,/, to: '$& nb,' },
  { find: /fn new\(\s+fut: F,/, to: (text: string) => text.replace('fut', `nb: ${NB}::Serving, fut`) },
  {
    find: /(let fut = |)H2Stream::new\((\s*)service\.call\(req\),([^;]*)\);/,
    to: `$1{ let nb = ${NB}::Serving::new(&req); let nb_context = nb.context(); let nb_fut = { let _guard = crate::__netbridge::netbridge_agent::enter(&nb_context); service.call(req) }; H2Stream::new($2nb, nb_fut,$3) };`,
  },
  { find: /match h\.poll\(cx\) \{/, to: 'match { let _guard = me.nb.enter(); h.poll(cx) } {' },
  {
    find: /let \(head, body\) = res\.into_parts\(\);/,
    to: `let (mut head, body) = res.into_parts(); me.nb.replied(head.status, &head.headers, &mut head.extensions); let mut nb = ${NB}::Sending::new(&mut head.extensions);`,
  },
  { find: /PipeToSendStream::new\(body, body_tx\)/, to: '$&.followed(nb)' },
  { find: /reply!\(me, res, true\);/, to: '$& nb.end();' },
];

const HYPER_1: Patch = {
  versions: /^1\./,
  added: { __netbridge: ['patches/hyper', 'patches/hyper1'] },
  files: {
    'src/lib.rs': [{ find: /^pub mod body;/m, to: '$& #[doc(hidden)] pub mod __netbridge;' }],
    // What an app reads of a response, or gets from a mock rule.
    'src/body/incoming.rs': [
      { find: /pub struct Incoming \{/, to: `$& pub(crate) nb: Option<Box<${NB}::Tee>>,` },
      { find: /Incoming \{ kind \}/, to: 'Incoming { nb: None, kind }' },
      {
        find: /impl Body for Incoming \{(\s+)type Data = Bytes;(\s+)type Error = crate::Error;/,
        to:
          'impl Body for Incoming { type Data = Bytes; type Error = crate::Error; ' +
          'fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<\'_>) -> Poll<Option<Result<Frame<Bytes>, crate::Error>>> { ' +
          `if let Some(given) = ${NB}::poll_given(&mut self.nb) { return given; } ` +
          `let polled = self.as_mut().nb_poll_frame(cx); if self.nb.is_some() { let is_end = self.nb_is_end_stream(); ${NB}::polled(&mut self, &polled, is_end); } polled } ` +
          `fn is_end_stream(&self) -> bool { ${NB}::given(&self.nb).is_none() && self.nb_is_end_stream() } ` +
          `fn size_hint(&self) -> SizeHint { ${NB}::given(&self.nb).map_or_else(|| self.nb_size_hint(), SizeHint::with_exact) } } impl Incoming {$1$2`,
      },
      { find: /\n {4}fn poll_frame\(/, to: '\n    fn nb_poll_frame(' },
      { find: /\n {4}fn is_end_stream\(&self\)/, to: '\n    fn nb_is_end_stream(&self)' },
      { find: /\n {4}fn size_hint\(&self\)/, to: '\n    fn nb_size_hint(&self)' },
      { find: /Poll<Option<Result<Frame<Self::Data>, Self::Error>>>/, to: 'Poll<Option<Result<Frame<Bytes>, crate::Error>>>' },
    ],
    'src/client/conn/http1.rs': HYPER_SEND(false),
    'src/client/conn/http2.rs': HYPER_SEND(true),
    'src/proto/h1/dispatch.rs': [
      ...HYPER_H1,
      { find: /\} else if frame\.is_trailers\(\) \{(\s+)\*clear_body = true;/, to: '$& self.nb.end();', times: 'any' },
    ],
    'src/proto/h2/mod.rs': [
      ...HYPER_H2,
      { find: /match ready!\(me\.stream\.as_mut\(\)\.poll_frame\(cx\)\) \{/, to: 'match { let _guard = me.nb.enter(); ready!(me.stream.as_mut().poll_frame(cx)) } {' },
      { find: /\} else if frame\.is_trailers\(\) \{/, to: '$& if let Some(trailers) = frame.trailers_ref() { me.nb.trailers(trailers); } me.nb.end();' },
    ],
    'src/proto/h2/client.rs': HYPER_H2_CLIENT,
    'src/proto/h2/server.rs': HYPER_H2_SERVER,
  },
};

const HYPER_0: Patch = {
  versions: /^0\.14\./,
  added: { __netbridge: ['patches/hyper', 'patches/hyper0'] },
  files: {
    'src/lib.rs': [{ find: /^pub mod body;/m, to: '$& #[doc(hidden)] pub mod __netbridge;' }],
    'src/body/body.rs': [
      { find: /pub struct Body \{/, to: `$& pub(crate) nb: Option<Box<${NB}::Tee>>,` },
      { find: /Body \{ kind, extra: None \}/, to: 'Body { nb: None, kind, extra: None }' },
      {
        find: /\n {8}self\.poll_eof\(cx\)/,
        to: `\n        let polled = self.poll_eof(cx); if self.nb.is_some() { let is_end = self.is_end_stream(); ${NB}::polled(&mut self, &polled, is_end); } polled`,
      },
      {
        find: /(fn poll_trailers\([\s\S]*?-> Poll<Result<Option<HeaderMap>, Self::Error>> \{)([\s\S]*?\n {8}\})\n {4}\}/,
        to: `$1 let polled = (|| -> Poll<Result<Option<HeaderMap>, crate::Error>> {$2})(); if self.nb.is_some() { ${NB}::polled_trailers(&mut self, &polled); } polled\n    }`,
      },
    ],
    'src/client/client.rs': [
      {
        find: /ResponseFuture::new\(self\.clone\(\)\.retryably_send_request\(req, pool_key\)\)/,
        to: `let client = self.clone(); ResponseFuture::new(${NB}::send(req, move |req| client.retryably_send_request(req, pool_key), crate::Error::new_connect))`,
      },
    ],
    'src/client/conn.rs': [
      { find: /enum ResponseFutureState \{/, to: `$& Followed(${NB}::Followed),` },
      {
        find: /let inner = match self\.dispatch\.send\(req\) \{/,
        to:
          `let mut req = req; let nb = ${NB}::direct(&mut req, false); ` +
          `if let Some(call) = ${NB}::diverted_by(&nb) { return ResponseFuture { inner: ResponseFutureState::Followed(${NB}::Followed::new(${NB}::divert(call, req))) }; } $&`,
      },
      {
        find: /(\n {8})ResponseFuture \{ inner \}/,
        to: `$1if nb.is_none() { return ResponseFuture { inner }; } ResponseFuture { inner: ResponseFutureState::Followed(${NB}::Followed::new(${NB}::watched(nb, ResponseFuture { inner }, |error| error))) }`,
      },
      { find: /ResponseFutureState::Waiting\(ref mut rx\) => \{/, to: 'ResponseFutureState::Followed(ref mut future) => future.poll(cx), $&' },
    ],
    'src/client/conn/http1.rs': HYPER_SEND(false),
    'src/client/conn/http2.rs': HYPER_SEND(true),
    'src/proto/h1/dispatch.rs': [
      ...HYPER_H1,
      // A body that is there as a whole goes out along with the head.
      { find: /self\.conn\.write_full_msg\(head, full\);/, to: 'self.nb.head(&head.headers, Some(Some(full.remaining() as u64))); self.nb.data(&full); self.nb.end(); $&' },
    ],
    'src/proto/h2/mod.rs': [
      ...HYPER_H2,
      { find: /match ready!\(me\.stream\.as_mut\(\)\.poll_data\(cx\)\) \{/, to: 'match { let _guard = me.nb.enter(); ready!(me.stream.as_mut().poll_data(cx)) } {' },
      { find: /match ready!\(me\.stream\.poll_trailers\(cx\)\) \{/, to: 'match { let _guard = me.nb.enter(); ready!(me.stream.poll_trailers(cx)) } {' },
      { find: /Ok\(Some\(trailers\)\) => \{/, to: '$& me.nb.trailers(&trailers); me.nb.end();' },
    ],
    'src/proto/h2/client.rs': HYPER_H2_CLIENT,
    'src/proto/h2/server.rs': HYPER_H2_SERVER,
  },
  optional: ['src/client/conn/http1.rs', 'src/client/conn/http2.rs'],
};

/** The client that reqwest and most others are built on. It knows the whole url, and why a connection failed. */
const HYPER_UTIL: Patch = {
  versions: /^0\.1\./,
  files: {
    'src/client/legacy/client.rs': [
      {
        find: /ResponseFuture::new\(self\.clone\(\)\.send_request\(req, pool_key\)\)/,
        to: 'let client = self.clone(); ResponseFuture::new(hyper::__netbridge::send(req, move |req| client.send_request(req, pool_key), |error| e!(Connect, error)))',
      },
    ],
  },
};

/** Tasks and blocking functions belong to the request that started them. */
const TOKIO: Patch = {
  versions: /^1\./,
  // The agent itself is in here, as hyper has tokio at hand, and the others have hyper.
  added: { __netbridge_agent: ['agent'] },
  files: {
    'src/lib.rs': [{ find: /^mod loom;/m, to: '$& #[doc(hidden)] pub mod __netbridge_agent;' }],
    'src/task/spawn.rs': [{ find: /crate::util::trace::task\(future,/, to: 'crate::util::trace::task(crate::__netbridge_agent::carry(future),' }],
    'src/task/local.rs': [{ find: /crate::util::trace::task\(future,/g, to: 'crate::util::trace::task(crate::__netbridge_agent::carry(future),', times: 'some' }],
    'src/runtime/handle.rs': [
      { find: /self\.(inner|spawner)\.(spawn|spawn_local)\(future, id/, to: 'self.$1.$2(crate::__netbridge_agent::carry(future), id', times: 'some' },
      { find: /BlockingTask::new\(func\)/, to: 'BlockingTask::new(crate::__netbridge_agent::carry_fn(func))', times: 'any' },
    ],
    'src/runtime/blocking/pool.rs': [
      { find: /BlockingTask::new\(func\)/, to: 'BlockingTask::new(crate::__netbridge_agent::carry_fn(func))', times: 'any' },
      { find: /blocking_task::<F, BlockingTask<F>>/, to: 'blocking_task::<F, BlockingTask<_>>', times: 'any' },
    ],
    'src/net/tcp/listener.rs': [{ find: /Ok\(TcpListener \{ io \}\)/g, to: '{ crate::__netbridge_agent::listening(io.local_addr()); $& }', times: 'some' }],
  },
};

/** The blocking client has a thread that makes its calls. */
const REQWEST: Patch = {
  versions: /^0\.1[1-9]\./,
  files: {
    'src/blocking/client.rs': [
      { find: /<\(async_impl::Request, OneshotResponse\)>/g, to: '<(async_impl::Request, OneshotResponse, Option<hyper::__netbridge::netbridge_agent::Carried>)>', times: 2 },
      {
        find: /while let Some\(\(req, req_tx\)\) = rx\.recv\(\)\.await \{/,
        to: 'while let Some((req, req_tx, nb)) = rx.recv().await { let _guard = nb.as_ref().map(|nb| hyper::__netbridge::netbridge_agent::enter(nb.context()));',
      },
      { find: /\.send\(\(req, tx\)\)/, to: '.send((req, tx, hyper::__netbridge::netbridge_agent::Carried::new(Default::default())))' },
    ],
  },
};

const ADD_ORIGIN: Edit[] = [
  {
    find: /let request = Request::from_parts\(head, body\);/,
    to:
      'if let Some(nb) = head.extensions.get::<hyper::__netbridge::netbridge_agent::Carried>() { nb.begin(|| head.uri.to_string(), ' +
      '|| head.headers.iter().map(|(name, value)| (name.as_str().to_string(), hyper::__netbridge::netbridge_agent::latin1(value.as_bytes()))).collect()); } $&',
  },
];

/** A gRPC call is sent by a task that looks after the connection. Here is where the app makes it. */
const TONIC: Patch = {
  versions: /^0\.(?:9|1\d)\./,
  files: {
    'src/client/grpc.rs': [
      {
        find: /let \(mut parts, body, extensions\) =(\s+)self\.streaming\(request, path, codec\)/,
        to: 'let mut request = request; request.extensions_mut().insert(hyper::__netbridge::netbridge_agent::Single); $&',
      },
      {
        find: /let request = self\.config\.prepare_request\(request, path\);(\s+)let response = self(\s+)\.inner(\s+)\.call\(request\)(\s+)\.await(\s+)\.map_err\(Status::from_error_generic\)\?;/,
        to:
          'let mut request = self.config.prepare_request(request, path); let nb = hyper::__netbridge::netbridge_agent::Carried::new(hyper::__netbridge::netbridge_agent::Shape { ' +
          'request_stream: !std::any::type_name::<S>().contains("::once::Once<"), response_stream: request.extensions_mut().remove::<hyper::__netbridge::netbridge_agent::Single>().is_none() }); ' +
          'if let Some(nb) = &nb { request.extensions_mut().insert(nb.clone()); } let mut nb = hyper::__netbridge::netbridge_agent::Carried::watch(&nb);$1' +
          'let response = self$2.inner$3.call(request)$4.await$5.map_err(Status::from_error_generic); nb.done(&response); let response = response?;',
      },
    ],
    'src/transport/service/add_origin.rs': ADD_ORIGIN,
    'src/transport/channel/service/add_origin.rs': ADD_ORIGIN,
  },
  optional: ['src/transport/service/add_origin.rs', 'src/transport/channel/service/add_origin.rs'],
};

/** This one sends and reads all by itself, on the thread of the app. */
const UREQ_3: Patch = {
  versions: /^3\./,
  added: { __netbridge: ['patches/ureq3'], '__netbridge/agent': ['agent'] },
  files: {
    // Only ours has any: it has to be told when the process ends.
    'src/lib.rs': [
      { find: /^#!\[forbid\(unsafe_code\)\]/m, to: '' },
      { find: /^mod agent;/m, to: '$& mod __netbridge;' },
    ],
    'src/pool.rs': [
      { find: /if let Some\(conn\) = pool\.get\(&key, max_idle_age, details\.now\) \{/, to: `if let (false, Some(conn)) = (${NB}::is_diverted(), pool.get(&key, max_idle_age, details.now)) {` },
      { find: /-> Result<Box<dyn Transport>, Error> \{/, to: `$& if let Some(transport) = ${NB}::connect(&details.timeout) { return transport; }` },
    ],
    'src/run.rs': [
      {
        find: /match call_run\(([\s\S]*?)\n {8}\)\? \{/,
        to: `match { let nb = ${NB}::start(call.method().as_str(), call.uri(), call.headers()); let result = call_run($1 &nb,\n        ); ${NB}::done(nb, result) }? {`,
      },
      { find: /timings: &mut CallTimings,(\s+)\) -> Result<CallResult, Error> \{/, to: `timings: &mut CallTimings, nb: &Option<${NB}::Sent>,$1) -> Result<CallResult, Error> {` },
      { find: /let mut connection = connect\((.*?)\)\?;(\s+)let mut call = call\.proceed\(\);/, to: `let mut connection = { let _diverted = ${NB}::divert(nb); connect($1)? };$2let mut call = call.proceed(); ${NB}::headers(nb, || call.headers_map());` },
      { find: /if (is_no_proxy \|\| |)!is_proxy \|\| is_proxy_local_resolve \{/, to: `if ${NB}::is_diverted() { agent.resolver.empty() } else $&` },
      { find: /=> send_body\(call, body, &mut connection, timings\)\?/, to: '=> send_body(call, body, &mut connection, timings, nb)?', times: 2 },
      { find: /timings: &mut CallTimings,(\s+)\) -> Result<Call<RecvResponse>, Error> \{/, to: `timings: &mut CallTimings, nb: &Option<${NB}::Sent>,$1) -> Result<Call<RecvResponse>, Error> {` },
      { find: /let output_used = body\.read\(output\)\?;/, to: `$& ${NB}::body(nb, &output[..output_used]);` },
      { find: /let n = body\.read\(tmp\)\?;/, to: `$& ${NB}::body(nb, &tmp[..n]);` },
      { find: /let is_following_redirects = redirect_count < config\.max_redirects\(\);/, to: `$& ${NB}::hold(nb, || timings.next_timeout(Timeout::RecvResponse))?;` },
      { find: /debug!\("\{:\?\}", DebugResponse\(&response\)\);/, to: `$& ${NB}::response(nb, &response);` },
      { find: /connection: Some\(connection\),/, to: `$& nb: ${NB}::tee(nb),` },
      { find: /pub\(crate\) struct BodyHandler \{/, to: `$& nb: Option<${NB}::Tee>,` },
      {
        find: /fn do_read\(&mut self, buf: &mut \[u8\]\) -> Result<usize, Error> \{/,
        to:
          `fn do_read(&mut self, buf: &mut [u8]) -> Result<usize, Error> { let result = self.nb_do_read(buf); if self.nb.is_some() { ` +
          `let is_end = self.call.as_ref().map_or(true, |call| !matches!(call.body_mode(), BodyMode::CloseDelimited) && call.can_proceed()); ${NB}::read(&mut self.nb, &result, buf, is_end); } result } ` +
          `fn nb_do_read(&mut self, buf: &mut [u8]) -> Result<usize, Error> {`,
      },
    ],
  },
};

/** Their calls netbridge can't see, and all that it tells is that the app makes some. */
const UREQ_2: Patch = {
  versions: /^2\./,
  added: { __netbridge: ['agent'] },
  files: {
    'src/lib.rs': [
      { find: /^#!\[forbid\(unsafe_code\)\]/m, to: '' },
      { find: /^mod agent;/m, to: '$& mod __netbridge;' },
    ],
    'src/unit.rs': [{ find: /^pub\(crate\) fn connect\([^{]*\) -> Result<Response, Error> \{/m, to: `$& ${NB}::unseen("ureq 2");` }],
  },
};
const CURL: Patch = {
  // The ones before are of the edition of 2015, which the agent isn't.
  versions: /^0\.4\.(?:3[7-9]|[4-9]\d|\d{3})$/,
  added: { __netbridge: ['patches/curl'], '__netbridge/agent': ['agent'] },
  files: {
    'src/lib.rs': [{ find: /^mod panic;/m, to: '$& mod __netbridge;' }],
    'src/easy/handler.rs': [{ find: /pub fn perform\(&self\) -> Result<\(\), Error> \{/, to: `$& ${NB}::unseen();` }],
    'src/multi.rs': [{ find: /pub fn (?:add|add2<H>)\(&self, [^{]*\) -> Result<Easy2?Handle(?:<H>)?, MultiError> \{/, to: `$& ${NB}::unseen();`, times: 2 }],
  },
};
const AWC: Patch = {
  versions: /^3\./,
  files: {
    'src/connect.rs': [{ find: /fn call\(&self, req: ConnectRequest\) -> Self::Future \{/, to: '$& tokio::__netbridge_agent::unseen("awc");' }],
  },
};

/** The server of Actix Web. Its client is awc. */
// The ones before 3.3 don't depend on tokio themselves, which is where the agent is.
const ACTIX: Patch = {
  versions: /^3\.(?!([0-2])\.)/,
  added: { __netbridge: ['patches/actix'] },
  files: {
    'src/lib.rs': [{ find: /^mod builder;/m, to: '$& mod __netbridge;' }],
    'src/h1/dispatcher.rs': [
      { find: /ServiceCall \{ #\[pin\] fut: S::Future \}/, to: `ServiceCall { #[pin] fut: ${NB}::Served<S::Future> }` },
      { find: /let fut = this\.flow\.service\.call\(req\);/, to: `let fut = ${NB}::serve(req, |req| this.flow.service.call(req));`, times: 'some' },
      { find: /StateProj::ServiceCall \{ fut \} => \{/, to: '$& let nb = fut.call();', times: 2 },
      { find: /let \(res, body\) = res\.into\(\)\.replace_body\(\(\)\);/, to: `let (res, body) = ${NB}::replied(&nb, res.into()).replace_body(());`, times: 2 },
    ],
    'src/h2/dispatcher.rs': [
      { find: /let fut = this\.flow\.service\.call\(req\);/, to: `let fut = ${NB}::serve(req, |req| this.flow.service.call(req)); let nb = fut.call();` },
      { find: /Ok\(res\) => handle_response\(res\.into\(\),/, to: `Ok(res) => handle_response(${NB}::replied(&nb, res.into()),` },
    ],
  },
};

/** By the name of the package. */
export const PATCHES: Record<string, Patch[]> = {
  'actix-http': [ACTIX],
  awc: [AWC],
  curl: [CURL],
  hyper: [HYPER_1, HYPER_0],
  'hyper-util': [HYPER_UTIL],
  tokio: [TOKIO],
  reqwest: [REQWEST],
  tonic: [TONIC],
  ureq: [UREQ_3, UREQ_2],
};

/** The files that change, with their new text. None if the crate isn't as expected. */
export function patchCrate(name: string, version: string, read: (file: string) => string | undefined): Map<string, string> | string {
  const patch = PATCHES[name]?.find(({ versions }) => versions.test(version));
  if (!patch) return 'no patch for that version';
  const changed = new Map<string, string>();
  for (const [file, edits] of Object.entries(patch.files)) {
    let text = read(file);
    if (text === undefined) {
      if (patch.optional?.includes(file)) continue;
      return `${file} isn't there`;
    }
    for (const { find, to, times = 1 } of edits) {
      const all = new RegExp(find.source, find.flags.includes('g') ? find.flags : `${find.flags}g`);
      const found = text.match(all)?.length ?? 0;
      if (times === 'some' ? found === 0 : times !== 'any' && found !== times) return `${file} has ${found} of ${find}`;
      const before = text.split('\n').length;
      text = typeof to === 'string' ? text.replace(all, to) : text.replace(all, to);
      if (text.split('\n').length !== before) return `${file} got another number of lines from ${find}`;
    }
    changed.set(file, text);
  }
  return changed;
}

export const addedTo = (name: string, version: string) => PATCHES[name]?.find(({ versions }) => versions.test(version))?.added ?? {};
