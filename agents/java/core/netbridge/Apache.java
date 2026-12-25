package netbridge;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.SocketTimeoutException;

/**
 * Apache HttpClient 4 and 5, but for the parts of them that wait for nothing. Both have an executor that writes a request
 * to a connection and reads the head of the response, and a class above it that sees to a connection first. They run once
 * for each request that goes out, also for a redirect.
 */
final class Apache {
    /** By the connection. */
    private static final Attached<Call> CALLS = new Attached<Call>();
    /** By the stream that the body of the response is read from. Only once that is gone nobody can read the rest. */
    private static final Attached<Call> BODIES = new Attached<Call>() {
        @Override
        void dropped(Call call) {
            if (call.isAnswered()) call.end(true, null, null);
        }
    };
    /** The call that this thread is sending. */
    private static final ThreadLocal<Call> SENDING = new ThreadLocal<Call>();
    /** Whether a request has gone out since the thread has asked for a connection. */
    private static final ThreadLocal<Boolean> IS_CONNECTED = new ThreadLocal<Boolean>();

    /** What 4 calls the server that a request is for. */
    private static final String HOST = "http.target_host";

    private Apache() {
    }

    static void addTo(Weaver weaver) {
        String four = "org/apache/http/", five = "org/apache/hc/";
        weaver.add(four + "impl/execchain/MainClientExec", "execute", "", new Connect(false))
            .add(four + "impl/execchain/MinimalClientExec", "execute", "", new Connect(false))
            .add(four + "protocol/HttpRequestExecutor", "execute", "", new Exchange(false))
            .add(five + "client5/http/impl/classic/ConnectExec", "execute", "", new Connect(true))
            .add(five + "core5/http/impl/io/HttpRequestExecutor", "execute", "HttpResponseInformationCallback;", new Exchange(true));
        for (String io : new String[] {four + "impl/io/", five + "core5/http/impl/io/"}) {
            for (String kind : new String[] {"ContentLength", "Chunked", "Identity"}) {
                weaver.add(io + kind + "InputStream", "read", "()", RECEIVED)
                    .add(io + kind + "InputStream", "read", "([BII)", RECEIVED)
                    .add(io + kind + "OutputStream", "write", "(I)", SENT)
                    .add(io + kind + "OutputStream", "write", "([BII)", SENT);
            }
        }
        for (String base : new String[] {four + "impl/", five + "core5/http/impl/io/"}) {
            weaver.add(base + "DefaultBHttpClientConnection", "receiveResponseEntity", "", CONNECTION)
                .add(base + "BHttpConnectionBase", "shutdown", "()", GONE)
                .add(base + "BHttpConnectionBase", "close", "", GONE);
        }
    }

    private static Headers headersOf(Object message, boolean isFive) throws Exception {
        Headers headers = new Headers();
        for (Object header : (Object[]) Its.call(message, isFive ? "getHeaders" : "getAllHeaders")) headers.add((String) Its.call(header, "getName"), Its.call(header, "getValue"));
        return headers;
    }

    private static String methodOf(Object request, boolean isFive) throws Exception {
        return (String) (isFive ? Its.call(request, "getMethod") : Its.call(Its.call(request, "getRequestLine"), "getMethod"));
    }

    /** `host`: that of the server, for 4. */
    private static String urlOf(Object request, Object host) throws Exception {
        String path = (String) (host == null ? Its.call(request, "getRequestUri") : Its.call(Its.call(request, "getRequestLine"), "getUri"));
        // It is a whole url if it goes through a proxy.
        if (path.startsWith("http://") || path.startsWith("https://")) return path;
        String server = host != null ? Its.call(host, "toURI").toString() : Its.call(request, "getScheme") + "://" + Its.call(request, "getAuthority");
        // 4 has these in it if they were left out.
        server = server.replaceFirst("^(https://.*):443$", "$1").replaceFirst("^(http://.*):80$", "$1");
        return server + (path.startsWith("/") ? path : "/" + path);
    }

    private static boolean isOwn(String url) {
        return url.startsWith("http://127.0.0.1:" + Link.PORT + "/") || url.startsWith("http://localhost:" + Link.PORT + "/") || Agent.isForBuild();
    }

    private static Call start(Object request, String url, boolean isFive, Rule rule) throws Exception {
        Message more = new Message().add("stack", Lines.ofApp());
        if (rule != null) more.add("mocked", rule.id).add("mockAction", rule.action);
        return new Call(methodOf(request, isFive), url, headersOf(request, isFive), Context.inbound(), more);
    }

    /** `execute(route, request, …)` of 4, and `execute(request, scope, chain)` of 5. They connect, and do all that comes after it. */
    private static final class Connect extends Hook {
        private final boolean isFive;

        Connect(boolean isFive) {
            this.isFive = isFive;
        }

        private Object requestIn(Object[] args) {
            return args[isFive ? 0 : 1];
        }

        private String urlIn(Object[] args) throws Exception {
            return urlOf(requestIn(args), isFive ? null : Its.call(args[2], "getAttribute", HOST) != null ? Its.call(args[2], "getAttribute", HOST) : Its.call(args[0], "getTargetHost"));
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            IS_CONNECTED.remove();
            String url = urlIn(args);
            if (isOwn(url)) return null;
            Object request = requestIn(args);
            Rule rule = Rule.of(methodOf(request, isFive), url);
            if (rule == null || !rule.isDiverted()) return null;
            Call call = start(request, url, isFive, rule);
            tellBody(request, call);
            int timeout = timeoutIn(args);
            try {
                if (rule.action.equals("fail")) {
                    if (!rule.hold(timeout)) throw new SocketTimeoutException("Read timed out");
                    throw rule.refused();
                }
                Answer answer = Answer.of(rule, methodOf(request, isFive), timeout);
                call.response(answer.status, answer.reason, answer.headers, false);
                call.responseBody(answer.body, 0, answer.body.length, null);
                call.end();
                return new Result(responseOf(answer, self.getClass().getClassLoader()));
            } catch (IOException error) {
                call.fail(error);
                IS_CONNECTED.set(true);
                throw new Thrown(error);
            } catch (Exception error) {
                // This one ends here, and the app makes it as if there were no rule.
                call.fail(error);
                throw error;
            }
        }

        private int timeoutIn(Object[] args) throws Exception {
            Object config = Its.call(isFive ? Its.get(args[1], "clientContext") : args[2], "getRequestConfig");
            return isFive ? millisecondsIn(Its.call(config, "getResponseTimeout")) : Math.max(0, (Integer) Its.call(config, "getSocketTimeout"));
        }

        private Object responseOf(Answer answer, ClassLoader loader) throws Exception {
            Object response, entity;
            String type = answer.headers.get("content-type");
            if (isFive) {
                String core = "org.apache.hc.core5.http.";
                response = Class.forName(core + "message.BasicClassicHttpResponse", false, loader).getConstructor(int.class, String.class).newInstance(answer.status, answer.reason);
                Class<?> types = Class.forName(core + "ContentType", false, loader);
                entity = Class.forName(core + "io.entity.ByteArrayEntity", false, loader).getConstructor(byte[].class, types)
                    .newInstance(answer.body, type == null ? null : types.getMethod("parse", CharSequence.class).invoke(null, type));
            } else {
                String core = "org.apache.http.";
                Class<?> versions = Class.forName(core + "ProtocolVersion", false, loader);
                Object version = versions.getConstructor(String.class, int.class, int.class).newInstance("HTTP", 1, 1);
                response = Class.forName(core + "message.BasicHttpResponse", false, loader).getConstructor(versions, int.class, String.class).newInstance(version, answer.status, answer.reason);
                entity = Class.forName(core + "entity.ByteArrayEntity", false, loader).getConstructor(byte[].class).newInstance((Object) answer.body);
                if (type != null) Its.call(entity, "setContentType", type);
            }
            for (String[] header : answer.headers.list) Its.call(response, "addHeader", header[0], header[1]);
            Its.call(response, "setEntity", entity);
            if (isFive) return response;
            Class<?> closeable = Class.forName("org.apache.http.impl.execchain.HttpResponseProxy", false, loader);
            return Its.create(closeable, response, null);
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) throws Throwable {
            // From then on the executor has told of it.
            if (IS_CONNECTED.get() != null) return;
            String url = urlIn(args);
            if (!isOwn(url)) start(requestIn(args), url, isFive, null).fail(error);
        }
    }

    private static int millisecondsIn(Object timeout) throws Exception {
        return timeout == null ? 0 : (int) Math.max(0, Math.min(Integer.MAX_VALUE, (Long) Its.call(timeout, "toMilliseconds")));
    }

    /** A body that isn't sent, as a rule answers. One that can be written only once stays as it is. */
    private static void tellBody(Object request, Call call) throws Exception {
        Object entity = Its.has(request, "getEntity", 0) ? Its.call(request, "getEntity") : null;
        if (entity == null || !(Boolean) Its.call(entity, "isRepeatable")) return;
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        Its.call(entity, "writeTo", (OutputStream) body);
        call.requestBody(body.toByteArray(), 0, body.size(), null);
    }

    /** `execute(request, connection, …, context)` */
    private static final class Exchange extends Hook {
        private final boolean isFive;

        Exchange(boolean isFive) {
            this.isFive = isFive;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object request = args[0];
            // For a proxy to make a tunnel of the connection.
            if (methodOf(request, isFive).equals("CONNECT")) return null;
            String url;
            if (isFive) {
                url = urlOf(request, null);
            } else {
                Object host = Its.call(args[2], "getAttribute", HOST);
                if (host == null) return null;
                url = urlOf(request, host);
            }
            IS_CONNECTED.set(true);
            if (isOwn(url)) return null;
            Rule rule = Rule.of(methodOf(request, isFive), url);
            Call call = start(request, url, isFive, rule);
            SENDING.set(call);
            return new Object[] {call, rule};
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object response) throws Throwable {
            if (state == null) return response;
            SENDING.remove();
            Call call = (Call) ((Object[]) state)[0];
            Rule rule = (Rule) ((Object[]) state)[1];
            Object timeout = Its.call(args[1], "getSocketTimeout");
            if (rule != null && !rule.isDiverted() && !rule.hold(isFive ? millisecondsIn(timeout) : (Integer) timeout)) {
                SocketTimeoutException late = new SocketTimeoutException("Read timed out");
                call.fail(late);
                throw new Thrown(late);
            }
            Object line = isFive ? response : Its.call(response, "getStatusLine");
            call.response((Integer) Its.call(line, isFive ? "getCode" : "getStatusCode"), (String) Its.call(line, "getReasonPhrase"), headersOf(response, isFive), false);
            Object entity = Its.call(response, "getEntity"), body = entity == null ? null : Its.call(entity, "getContent");
            if (body == null || (Long) Its.call(entity, "getContentLength") == 0) call.end();
            else BODIES.put(body, call);
            return response;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            SENDING.remove();
            if (state != null) ((Call) ((Object[]) state)[0]).fail(error);
        }
    }

    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Call call = SENDING.get();
            if (call == null) return null;
            if (args.length == 1) call.requestBody(new byte[] {((Integer) args[0]).byteValue()}, 0, 1, null);
            else call.requestBody((byte[]) args[0], (Integer) args[1], (Integer) args[2], null);
            return null;
        }
    };

    private static final Hook RECEIVED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            Call call = BODIES.get(self);
            if (call == null) return result;
            int count = (Integer) result;
            if (count < 0) call.end();
            else if (args.length == 0) call.responseBody(new byte[] {(byte) count}, 0, 1, null);
            else call.responseBody((byte[]) args[0], (Integer) args[1], count, null);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Call call = BODIES.get(self);
            if (call != null) call.fail(error);
        }
    };

    /** The connection that the body of a response comes from. */
    private static final Hook CONNECTION = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Call call = SENDING.get();
            if (call != null) CALLS.put(self, call);
            return null;
        }
    };

    /** One that the app doesn't want the rest of a body from is closed. */
    private static final Hook GONE = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Call call = CALLS.remove(self);
            if (call != null && call.isAnswered()) call.end(true, null, null);
            return null;
        }
    };
}
