package netbridge;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.MalformedURLException;
import java.net.Proxy;
import java.net.SocketTimeoutException;
import java.net.URL;

/**
 * HttpURLConnection, which RestTemplate, Feign and many SDKs use if there is nothing else. The JDK has a class
 * `HttpClient` of its own under it, that writes a request and reads what comes back. There is one of those for each
 * request that goes out, also for redirects, and it is the same for https.
 */
final class UrlConnections {
    /** A request that is under way. */
    private static final class Exchange {
        final URL url;
        final Rule rule;
        /** The answer to it was held back already. */
        boolean isHeld;

        Exchange(URL url, Rule rule) {
            this.url = url;
            this.rule = rule;
        }
    }

    /** By the client that has it. */
    private static final Attached<Exchange> EXCHANGES = new Attached<Exchange>();
    /** By that client, by the connection, and by the streams of both sides. */
    private static final Attached<Call> CALLS = new Attached<Call>();

    private UrlConnections() {
    }

    static void addTo(Weaver weaver) {
        String connection = "sun/net/www/protocol/http/HttpURLConnection", client = "sun/net/www/http/HttpClient";
        String secure = "sun/net/www/protocol/https/AbstractDelegateHttpsURLConnection";
        weaver.add(connection, "getNewHttpClient", "", CONNECT)
            .add(secure, "getNewHttpClient", "", CONNECT)
            .add(connection, "connect", "()V", new Connect())
            .add(secure, "connect", "()V", CONNECT_SECURELY)
            .add(connection, "writeRequests", "()V", GO_ON)
            .add(client, "writeRequests", "Lsun/net/www/http/PosterOutputStream;Z)", WRITE)
            .add(client, "parseHTTP", "", READ)
            .add(connection, "getInputStream0", "", BODY)
            .add(connection, "getErrorStream", "", BODY)
            .add(connection, "getOutputStream0", "", UPLOAD)
            .add(connection, "disconnect", "", DISCONNECT)
            .add(connection + "$HttpInputStream", "read", "([BII)", BODY_READ)
            .add(connection + "$HttpInputStream", "close", "()", BODY_CLOSED)
            .add(connection + "$StreamingOutputStream", "write", "(I)", SENT)
            .add(connection + "$StreamingOutputStream", "write", "([BII)", SENT)
            .add(connection + "$StreamingOutputStream", "close", "()", SENT);
    }

    private static Rule ruleOf(HttpURLConnection connection) {
        URL url = connection.getURL();
        return Link.isOwn(url.getHost(), url.getPort()) ? null : Rule.of(connection.getRequestMethod(), url.toString());
    }

    /** `getNewHttpClient(url, proxy, timeout)`, and the same with whether one that is there already will do. */
    private static final Hook CONNECT = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            HttpURLConnection connection = (HttpURLConnection) self;
            goesOn(connection);
            Exchange exchange = new Exchange((URL) args[0], ruleOf(connection));
            if (exchange.rule == null || !exchange.rule.isDiverted()) return exchange;
            if (exchange.rule.action.equals("fail")) {
                exchange.rule.hold(connection.getConnectTimeout());
                java.net.ConnectException refused = exchange.rule.refused();
                Headers headers = new Headers();
                new Call(connection.getRequestMethod(), exchange.url.toString(), headers, Context.inbound(), told(exchange.rule)).fail(refused);
                TOLD.put(refused, true);
                throw new Hook.Thrown(refused);
            }
            Class<?> client = Class.forName("sun.net.www.http.HttpClient");
            Object own = Its.invoke(client.getMethod("New", URL.class, Proxy.class, int.class, boolean.class, Class.forName("sun.net.www.protocol.http.HttpURLConnection")),
                null, new URL(exchange.rule.url()), Proxy.NO_PROXY, args[2], false, self);
            EXCHANGES.put(own, exchange);
            return new Hook.Result(own);
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            if (state != null) EXCHANGES.put(result, (Exchange) state);
            return result;
        }
    };

    /** Errors of calls that the collector knows of already. */
    private static final Attached<Boolean> TOLD = new Attached<Boolean>();

    /** It could not connect, so there is no request that could be seen. */
    private static class Connect extends Hook {
        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) throws Throwable {
            HttpURLConnection connection = (HttpURLConnection) self;
            URL url = connection.getURL();
            if (TOLD.get(error) != null || Link.isOwn(url.getHost(), url.getPort())) return;
            Headers headers = headersIn(Its.get(self, "userHeaders"), 0);
            new Call(connection.getRequestMethod(), withoutFragment(url), headers, Context.inbound(), told(null)).fail(error);
        }
    }

    /** What a mock rule answers comes without TLS. The rest of what https does after it has connected is left out then. */
    private static final Hook CONNECT_SECURELY = new Connect() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            if ((Boolean) Its.get(self, "connected")) return null;
            Rule rule = ruleOf((HttpURLConnection) self);
            if (rule == null || !rule.isDiverted()) return null;
            try {
                Its.call(self, "plainConnect");
            } catch (IOException error) {
                throw new Hook.Thrown(error);
            }
            return new Hook.Result(null);
        }
    };

    /** It has had a response, and sends another request because of it: to where that has pointed, or with a password. */
    private static void goesOn(HttpURLConnection connection) {
        Call before = CALLS.remove(connection);
        if (before != null) before.end();
    }

    /** The connection that this thread is writing a request for. */
    private static final ThreadLocal<Object> WRITING = new ThreadLocal<Object>();
    /** Its last request. The streams have the connection too, so only once that is gone nobody can read the rest. */
    private static final Attached<Call> WRITTEN = new Attached<Call>() {
        @Override
        void dropped(Call call) {
            // The app may have asked for the status only.
            call.end(true, null, null);
        }
    };

    /** It is the same client if the server only wants a password. */
    private static final Hook GO_ON = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            goesOn((HttpURLConnection) self);
            WRITING.set(self);
            return null;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            WRITING.remove();
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            WRITING.remove();
        }
    };

    private static Message told(Rule rule) {
        Message more = new Message().add("stack", Lines.ofApp());
        return rule == null ? more : more.add("mocked", rule.id).add("mockAction", rule.action);
    }

    /** `writeRequests(headers, body, isStreaming)`. The first of the headers is the line of the request. */
    private static final Hook WRITE = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object head = args[0];
            String[] line = ((String) Its.call(head, "getKey", 0)).split(" ");
            // That one is for a proxy, and the real one comes after it.
            if (line[0].equals("CONNECT")) return null;
            Exchange exchange = EXCHANGES.get(self);
            URL url = exchange != null ? exchange.url : new URL((URL) Its.get(self, "url"), line[1]);
            if (Link.isOwn(url.getHost(), url.getPort())) return null;
            // The server has closed a connection that was used before, and the same request goes out over a new one.
            Object connection = WRITING.get();
            Call before = WRITTEN.get(connection);
            if (before != null && !before.isAnswered() && !before.isOver()) {
                CALLS.put(self, before);
                return before;
            }
            Headers headers = headersIn(head, 1);
            Call call = new Call(line[0], withoutFragment(url), headers, Context.inbound(), told(exchange == null ? null : exchange.rule));
            CALLS.put(self, call);
            WRITTEN.put(connection, call);
            if (args[1] != null) {
                byte[] body = ((java.io.ByteArrayOutputStream) args[1]).toByteArray();
                call.requestBody(body, 0, body.length, null);
            }
            return call;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state != null) ((Call) state).fail(error);
        }
    };

    private static String withoutFragment(URL url) throws MalformedURLException {
        return url.getRef() == null ? url.toString() : new URL(url.getProtocol(), url.getHost(), url.getPort(), url.getFile()).toString();
    }

    /** What is in a MessageHeader. The first line is that of the request or the status, if it has one. */
    private static Headers headersIn(Object head, int from) throws Exception {
        Headers headers = new Headers();
        for (int i = from; ; i++) {
            Object name = Its.call(head, "getKey", i), value = Its.call(head, "getValue", i);
            if (name == null && value == null) return headers;
            headers.add((String) name, value);
        }
    }

    /** `parseHTTP(headers, …, connection)` waits for the response and reads its head. */
    private static final Hook READ = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Call call = CALLS.get(self);
            Exchange exchange = EXCHANGES.get(self);
            HttpURLConnection connection = (HttpURLConnection) args[args.length - 1];
            if (call != null && exchange != null && exchange.rule != null && !exchange.rule.isDiverted() && !exchange.isHeld && !exchange.rule.hold(connection.getReadTimeout())) {
                SocketTimeoutException late = new SocketTimeoutException("Read timed out");
                call.fail(late);
                throw new Hook.Thrown(late);
            }
            // It can start over in there, if the server has closed a connection that was used before.
            if (exchange != null && call != null) exchange.isHeld = true;
            return call;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Call call = (Call) state;
            if (call == null || call.isAnswered()) return result;
            String line = (String) Its.call(args[0], "getValue", 0);
            if (line == null || !line.startsWith("HTTP/")) return result;
            String[] parts = line.split(" +", 3);
            int status = Integer.parseInt(parts[1]);
            // More comes after that one.
            if (status == 100) return result;
            Headers headers = headersIn(args[0], 1);
            call.response(status, parts.length > 2 ? parts[2] : "", headers, false);
            HttpURLConnection connection = (HttpURLConnection) args[args.length - 1];
            boolean isEmpty = "0".equals(headers.get("content-length")) || status == 204 || status == 304 || connection.getRequestMethod().equals("HEAD");
            if (isEmpty) call.end();
            else {
                CALLS.put(connection, call);
                WRITTEN.put(connection, call);
            }
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state != null) ((Call) state).fail(error);
        }
    };

    /** The stream that the app reads the response from. */
    private static final Hook BODY = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Object stream = result == null ? null : Its.get(self, "inputStream");
            Call call = CALLS.get(self);
            if (stream != null && call != null) CALLS.put(stream, call);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) throws Throwable {
            // For a status such as 404 it is an error, and the app can ask for another stream then.
            after(state, self, args, self);
        }
    };

    /** Reading a single byte leads to here too. */
    private static final Hook BODY_READ = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            Call call = CALLS.get(self);
            if (call == null) return result;
            int count = (Integer) result;
            if (count < 0) call.end();
            else call.responseBody((byte[]) args[0], (Integer) args[1], count, null);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Call call = CALLS.get(self);
            if (call != null) call.fail(error);
        }
    };

    private static final Hook BODY_CLOSED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Call call = CALLS.get(self);
            if (call != null && !call.isOver()) call.end(!isRead(self), null, null);
            return null;
        }
    };

    /** Whether nothing but the end is left. One that has no length says so after its last byte, and few look for it. */
    private static boolean isRead(Object stream) throws Exception {
        Object in = Its.get(stream, "in");
        return in.getClass().getSimpleName().equals("ChunkedInputStream") && ((InputStream) in).available() == 0 && Its.get(in, "state").equals(5);
    }

    private static final Hook DISCONNECT = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            Call call = CALLS.get(self);
            // By now the stream is closed, if the app had one.
            if (call != null) call.end(true, null, null);
            return result;
        }
    };

    /** A body that goes out while the app writes it. By now the request is under way. */
    private static final Hook UPLOAD = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Call call = CALLS.get(Its.get(self, "http"));
            if (call != null && (Boolean) Its.call(self, "streaming")) CALLS.put(result, call);
            return result;
        }
    };

    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Call call = CALLS.get(self);
            if (call == null) return null;
            if (args.length == 0) return null;
            if (args.length == 1) call.requestBody(new byte[] {((Integer) args[0]).byteValue()}, 0, 1, null);
            else call.requestBody((byte[]) args[0], (Integer) args[1], (Integer) args[2], null);
            return null;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Call call = CALLS.get(self);
            if (call != null) call.fail(error);
        }
    };
}
