package netbridge;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.SocketTimeoutException;
import java.util.List;

/**
 * OkHttp 3 to 5, and with it Retrofit. It sends a request through a list of interceptors, which each make the next one
 * do its part. The last two connect and talk to the server. They run once for each request that goes out, also for a
 * redirect, and not for what is in the cache.
 */
final class OkHttp {
    /** Where a call that OkHttp runs in one of its own threads was made. */
    private static final class Origin {
        final List<Message> stack = Lines.ofApp();
        final Call parent = Context.inbound();
    }

    /** By OkHttp's own Call. */
    private static final Attached<Origin> ORIGINS = new Attached<Origin>();
    /** By that, and by what its request is written to. Both can be gone long before the app has read the response. */
    private static final Attached<Call> CALLS = new Attached<Call>();
    /** By what the body of the response is read from. Only once that is gone nobody can read the rest. */
    private static final Attached<Call> BODIES = new Attached<Call>() {
        @Override
        void dropped(Call call) {
            if (call.isAnswered()) call.end(true, null, null);
        }
    };
    /** The call that this thread has made last, and the one that it writes the body for. */
    private static final ThreadLocal<Call> LAST = new ThreadLocal<Call>(), WRITING = new ThreadLocal<Call>();
    /** What a mock rule has it fail with. */
    private static final Attached<Boolean> REFUSED = new Attached<Boolean>();

    private OkHttp() {
    }

    static void addTo(Weaver weaver) {
        String own = "okhttp3/internal/", buffer = "(Lokio/Buffer;J)";
        // What is not in one of the versions is no trouble.
        weaver.add("okhttp3/RealCall", "enqueue", "", ENQUEUE)
            .add(own + "connection/RealCall", "enqueue", "", ENQUEUE)
            .add(own + "cache/CacheInterceptor", "intercept", "", MOCK)
            .add(own + "connection/ConnectInterceptor", "intercept", "", CALL)
            .add(own + "http/CallServerInterceptor", "intercept", "", SERVER)
            .add(own + "http/RetryAndFollowUpInterceptor", "followUpRequest", "", FOLLOW_UP)
            .add(own + "http/RetryAndFollowUpInterceptor", "recover", "", RECOVER)
            .add(own + "connection/Exchange$RequestBodySink", "write", buffer, SENT)
            .add(own + "http/CallServerInterceptor$CountingSink", "write", buffer, SENT);
        for (String source : new String[] {"connection/Exchange$ResponseBodySource", "http2/Http2Codec$StreamFinishingSource"}) {
            weaver.add(own + source, "read", buffer, RECEIVED).add(own + source, "close", "()", CLOSED);
        }
        // Up to 3.12 each kind of body has a class of its own, which closes in its own way.
        weaver.add(own + "http1/Http1Codec$AbstractSource", "read", buffer, RECEIVED)
            .add(own + "http1/Http1Codec$AbstractSource", "endOfInput", "", OLD_END);
        for (String kind : new String[] {"FixedLength", "Chunked", "UnknownLength"}) {
            weaver.add(own + "http1/Http1Codec$" + kind + "Source", "read", buffer, OLD_ERROR).add(own + "http1/Http1Codec$" + kind + "Source", "close", "()", OLD_CLOSE);
        }
    }

    private static final Hook ENQUEUE = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            ORIGINS.put(self, new Origin());
            return null;
        }
    };

    private static Headers headersOf(Object message) throws Exception {
        Object from = Its.call(message, "headers");
        Headers headers = new Headers();
        for (int i = 0, count = (Integer) Its.call(from, "size"); i < count; i++) headers.add((String) Its.call(from, "name", i), Its.call(from, "value", i));
        return headers;
    }

    private static Object requestOf(Object chain) throws Exception {
        return Its.call(chain, "request");
    }

    private static Call start(Object chain, Rule rule) throws Exception {
        Object of = Its.call(chain, "call"), request = requestOf(chain);
        Origin origin = ORIGINS.get(of);
        if (origin == null) origin = new Origin();
        Message more = new Message().add("stack", origin.stack);
        if (rule != null) more.add("mocked", rule.id).add("mockAction", rule.action);
        Call call = new Call((String) Its.call(request, "method"), Its.call(request, "url").toString(), headersOf(request), origin.parent, more);
        CALLS.put(of, call);
        LAST.set(call);
        return call;
    }

    private static boolean isOwn(Object chain) throws Exception {
        Object url = Its.call(requestOf(chain), "url");
        return Link.isOwn((String) Its.call(url, "host"), (Integer) Its.call(url, "port"));
    }

    private static Rule ruleOf(Object chain) throws Exception {
        Object request = requestOf(chain);
        return Rule.of((String) Its.call(request, "method"), Its.call(request, "url").toString());
    }

    private static int timeoutOf(Object chain) throws Exception {
        return Its.has(chain, "readTimeoutMillis", 0) ? (Integer) Its.call(chain, "readTimeoutMillis") : 0;
    }

    /** `intercept(chain)` of the one that looks into the cache. A rule goes before that, and nothing it answers is kept. */
    private static final Hook MOCK = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object chain = args[0];
            if (isOwn(chain)) return null;
            Rule rule = ruleOf(chain);
            if (rule == null || !rule.isDiverted()) return null;
            Call call = start(chain, rule);
            Object request = requestOf(chain), body = Its.call(request, "body");
            if (body != null) tellBody(body, call);
            try {
                if (rule.action.equals("fail")) {
                    if (!rule.hold(timeoutOf(chain))) throw new SocketTimeoutException("timeout");
                    throw rule.refused();
                }
                Answer answer = Answer.of(rule, (String) Its.call(request, "method"), timeoutOf(chain));
                call.response(answer.status, answer.reason, answer.headers, false);
                call.responseBody(answer.body, 0, answer.body.length, null);
                call.end();
                return new Result(responseOf(request, answer));
            } catch (IOException error) {
                call.fail(error);
                REFUSED.put(error, true);
                throw new Thrown(error);
            } catch (Exception error) {
                // This one ends here, and the app makes it as if there were no rule.
                call.fail(error);
                throw error;
            }
        }
    };

    /** A body that isn't sent, as a rule answers. One that can be written only once stays as it is. */
    private static void tellBody(Object body, Call call) throws Exception {
        if (Its.has(body, "isOneShot", 0) && (Boolean) Its.call(body, "isOneShot") || Its.has(body, "isDuplex", 0) && (Boolean) Its.call(body, "isDuplex")) return;
        Object buffer = Class.forName("okio.Buffer", false, body.getClass().getClassLoader()).getConstructor().newInstance();
        Its.call(body, "writeTo", buffer);
        byte[] data = (byte[]) Its.call(buffer, "readByteArray");
        call.requestBody(data, 0, data.length, null);
    }

    private static Object responseOf(Object request, Answer answer) throws Exception {
        ClassLoader loader = request.getClass().getClassLoader();
        Object builder = Class.forName("okhttp3.Response$Builder", false, loader).getConstructor().newInstance();
        Object type = null;
        for (String[] header : answer.headers.list) Its.call(builder, "addHeader", header[0], header[1]);
        String named = answer.headers.get("content-type");
        if (named != null) type = Class.forName("okhttp3.MediaType", false, loader).getMethod("parse", String.class).invoke(null, named);
        Class<?> body = Class.forName("okhttp3.ResponseBody", false, loader);
        Its.call(builder, "request", request);
        Its.call(builder, "protocol", Class.forName("okhttp3.Protocol", false, loader).getField("HTTP_1_1").get(null));
        Its.call(builder, "code", answer.status);
        Its.call(builder, "message", answer.reason);
        Its.call(builder, "body", body.getMethod("create", Class.forName("okhttp3.MediaType", false, loader), byte[].class).invoke(null, type, answer.body));
        return Its.call(builder, "build");
    }

    /** It would try again, as another address of the same host may still work. */
    private static final Hook RECOVER = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            return REFUSED.get(args[0]) == null ? null : new Result(false);
        }
    };

    /** `intercept(chain)` of the one that connects, and has the next one do all the rest. */
    private static final Hook CALL = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            return isOwn(args[0]) ? null : start(args[0], ruleOf(args[0]));
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state != null) ((Call) state).fail(error);
        }
    };

    /** `intercept(chain)` of the one that talks to the server. The app's network interceptors were there before it. */
    private static final Hook SERVER = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Call call = CALLS.get(Its.call(args[0], "call"));
            if (call == null || call.isOver()) return null;
            call.request(headersOf(requestOf(args[0])));
            WRITING.set(call);
            return call;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object response) throws Throwable {
            if (state == null) return response;
            WRITING.remove();
            Call call = (Call) state;
            Rule rule = ruleOf(args[0]);
            if (rule != null && !rule.isDiverted() && !rule.hold(timeoutOf(args[0]))) {
                SocketTimeoutException late = new SocketTimeoutException("timeout");
                Its.call(response, "close");
                call.fail(late);
                throw new Thrown(late);
            }
            int status = (Integer) Its.call(response, "code");
            Headers headers = headersOf(response);
            call.response(status, (String) Its.call(response, "message"), headers, Its.call(response, "protocol").toString().equals("h2"));
            Object body = Its.call(response, "body");
            if (status == 101 || status == 204 || status == 304 || body == null || "0".equals(headers.get("content-length")) || Its.call(requestOf(args[0]), "method").equals("HEAD")) call.end();
            else BODIES.put(Its.get(Its.call(body, "source"), "source"), call);
            return response;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            WRITING.remove();
        }
    };

    /** Whether there is another request to be made, as after a redirect. Then nobody reads the rest of this response. */
    private static final Hook FOLLOW_UP = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object request) {
            Call last = LAST.get();
            if (request != null && last != null) last.end();
            return request;
        }
    };

    private static byte[] bytesIn(Object buffer, long from, long count) throws Exception {
        ByteArrayOutputStream data = new ByteArrayOutputStream((int) count);
        if (count > 0) Its.call(buffer, "copyTo", (OutputStream) data, from, count);
        return data.toByteArray();
    }

    /** `write(buffer, count)` takes that much from the start of the buffer. */
    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Call call = WRITING.get();
            // A body that is written while the response comes in already, from a thread of the app.
            if (call == null) call = CALLS.get(self);
            else if (CALLS.get(self) == null) CALLS.put(self, call);
            long count = (Long) args[1];
            if (call == null || count <= 0) return null;
            call.requestBody(bytesIn(args[0], 0, call.wantedOfRequest(count)), 0, (int) count, null);
            return null;
        }
    };

    /** `read(buffer, most)` adds to the end of the buffer. */
    private static final Hook RECEIVED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Call call = BODIES.get(self);
            if (call == null || call.isOver()) return result;
            long count = (Long) result;
            if (count < 0) call.end();
            else call.responseBody(bytesIn(args[0], (Long) Its.call(args[0], "size") - count, call.wantedOfResponse(count)), 0, (int) count, null);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Call call = BODIES.get(self);
            if (call != null) call.fail(error);
        }
    };

    /** While it reads something else than data, such as how much of it follows. */
    private static final Hook OLD_ERROR = new Hook() {
        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Call call = BODIES.get(self);
            if (call != null && CLOSING.get(self) == null) call.fail(error);
        }
    };

    /** To use the connection again it looks for the end of the body, for a moment. The app doesn't get to know what comes of that. */
    private static final Attached<Boolean> CLOSING = new Attached<Boolean>();

    private static final Hook OLD_CLOSE = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            CLOSING.put(self, true);
            return null;
        }
    };

    private static final Hook CLOSED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Call call = BODIES.get(self);
            if (call != null && !call.isOver()) call.end(!isRead(Its.call(self, "delegate")), null, null);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Call call = BODIES.get(self);
            if (call != null) call.end(true, null, null);
        }
    };

    /** Whether nothing but the end was left. One that has no length says so after its last byte, and few look for it. */
    private static boolean isRead(Object source) throws Exception {
        String name = source.getClass().getName();
        if (name.endsWith("$ChunkedSource")) return !(Boolean) Its.get(source, "hasMoreChunks");
        return name.endsWith("$FramingSource") && (Boolean) Its.get(source, "finished") && Its.call(Its.get(source, "readBuffer"), "size").equals(0L) && Its.call(Its.get(source, "receiveBuffer"), "size").equals(0L);
    }

    /** `endOfInput(isWhole, error)` */
    private static final Hook OLD_END = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Call call = BODIES.get(self);
            if (call == null) return null;
            if (args.length > 1 && args[1] != null) call.fail((Throwable) args[1]);
            else call.end(!(Boolean) args[0], null, null);
            return null;
        }
    };
}
