package netbridge;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.TimeoutException;

/**
 * Vert.x from 4.0 on, and with it Quarkus. Its client first gets a connection for a request, and the app gets the request
 * once there is one. From there on it is up to Netty. Its server has a context for each request, which is what the app is in
 * wherever it goes on with it.
 */
final class Vertx {
    /** A call from where the app has asked for it. */
    private static final class Asked extends Netty.Exchange {
        final List<Message> stack;
        /** Where the app has asked for it: the first part of the url, and the rest. */
        final String origin, path;
        /** Set if a rule has the app wait for the answer, until there is one. From there on the app is waiting. */
        boolean isLate, isWaiting;

        Asked(Call call, Call parent, Rule rule, List<Message> stack, String origin, String path) {
            super(call, parent, rule);
            this.stack = stack;
            this.origin = origin;
            this.path = path;
        }

        /** To a proxy it goes with the whole url. */
        @Override
        String movedTo(String now) {
            return now.equals(path) || !now.startsWith("/") ? null : origin + now;
        }
    }

    private static final String CORE = "io/vertx/core/", HTTP = CORE + "http/impl/", OPTIONS = "Lio/vertx/core/http/RequestOptions;";
    /** By the stream of the connection that has it, and for a while by what the app waits for. */
    private static final Attached<Asked> ASKED = new Attached<Asked>();
    /** By the context that the app is in for a request. */
    private static final Attached<Call> BY_CONTEXT = new Attached<Call>();
    /** What to go back to at the end of each part that this thread runs in a context. */
    private static final ThreadLocal<ArrayDeque<Object>> PARTS = new ThreadLocal<ArrayDeque<Object>>();
    private static final Object NOTHING = new Object();
    /** Where the call was made that this thread goes on with, as with a redirect. */
    static final ThreadLocal<List<Message>> STACK = new ThreadLocal<List<Message>>();
    /** Set while the client looks for a connection to the collector, which talks HTTP/1.1 and isn't behind a proxy. */
    private static final ThreadLocal<Boolean> IS_DIVERTED = new ThreadLocal<Boolean>();

    private Vertx() {
    }

    static void addTo(Weaver weaver) {
        String promise = "Lio/vertx/core/impl/future/PromiseInternal;)";
        weaver.add(HTTP + "HttpClientImpl", "request", "(" + OPTIONS + promise, new Requested(false))
            .add(HTTP + "HttpClientImpl", "doRequest", "(" + OPTIONS + promise, new Requested(false))
            // In version 5.
            .add(HTTP + "HttpClientImpl", "doRequest", "Ljava/lang/Integer;Ljava/lang/String;" + OPTIONS + ")", new Requested(true))
            .add(HTTP + "UnpooledHttpClientConnection", "request", "ContextInternal;" + OPTIONS, REQUESTED_THERE)
            .add(CORE + "http/HttpClientOptions", "getProtocolVersion", "", PROTOCOL)
            .add(CORE + "net/ClientOptionsBase", "getProxyOptions", "", PROXY)
            .add(HTTP + "HttpClientBase", "computeProxyOptions", "", PROXY)
            .add(HTTP + "tcp/TcpHttpClientTransport", "connect", "HttpConnectParams;Lio/vertx/core/spi/", CONNECTS);
        for (String client : new String[] {"HttpClientImpl", "HttpClientBase"}) weaver.add(HTTP + client, "webSocket", "WebSocketConnectOptions;" + promise, new Socket(0));
        weaver.add(HTTP + "WebSocketClientImpl", "webSocket", "WebSocketConnectOptions;Lio/vertx/core/Promise;", new Socket(1))
            .add(HTTP + "WebSocketGroup", "connect", "", SOCKET_CONNECTS);
        for (String connection : new String[] {"Http1xClientConnection", "http1/Http1ClientConnection"}) {
            weaver.add(HTTP + connection, "beginRequest", "", BEGUN)
                .add(HTTP + connection, "toWebSocket", "", SOCKET_BEGUN)
                .add(HTTP + connection, "checkLifecycle", "", DONE)
                .add(HTTP + connection, "handleException", "", BROKEN)
                .add(HTTP + connection, "handleClosed", "", BROKEN);
        }
        weaver.add(HTTP + "VertxHttp2Stream", "init", "", STREAM_BEGUN)
            .add(HTTP + "http2/DefaultHttp2Stream", "init", "", STREAM_BEGUN);
        for (String connection : new String[] {"Http2ConnectionBase", "http2/codec/Http2ConnectionImpl"}) {
            for (String method : new String[] {"onConnectionError", "onStreamError", "handleClosed"}) weaver.add(HTTP + connection, method, "", BROKEN);
        }
        for (String request : new String[] {"HttpClientRequestBase", "HttpClientRequestImpl"}) {
            weaver.add(HTTP + request, "reset", "Ljava/lang/Throwable;)", RESET)
                .add(HTTP + request, "cancel", "(Ljava/lang/Throwable;)", RESET);
        }
        weaver.add(HTTP + "HttpClientRequestBase", "handleResponse", "(Lio/vertx/core/http/HttpClientResponse;)", ANSWERED)
            .add(HTTP + "HttpClientRequestBase", "handleClosed", "()", RECEIVED_ALL)
            .add(HTTP + "HttpClientRequestImpl", "handleResponse", "HttpClientResponse;J)", FOLLOWED)
            .add(HTTP + "HttpClientRequestBase", "absoluteURI", "", URL);
        // From 4.1 to 4.4 it makes the other call once it has all of the first response, in a lambda that has another number in each version.
        for (int i = 0; i < 10; i++) weaver.add(HTTP + "HttpClientRequestImpl", "lambda$handleResponse$" + i, "JLio/vertx/core/AsyncResult;)", FOLLOWED);
        addServerTo(weaver);
    }

    private static void addServerTo(Weaver weaver) {
        weaver.add(HTTP + "Http1xServerConnection", "handleMessage", "", RECEIVED)
            .add(HTTP + "http1/Http1ServerConnection", "handleMessage", "", RECEIVED)
            .add(CORE + "impl/VertxImpl", "beginDispatch", "", new Begins(true))
            .add(CORE + "impl/VertxImpl", "endDispatch", "", ENDS)
            // Before 4.4.
            .add(CORE + "impl/AbstractContext", "beginDispatch", "", new Begins(false))
            .add(CORE + "impl/AbstractContext", "endDispatch", "", ENDS);
        for (String context : new String[] {"ContextBase", "ContextImpl", "DuplicatedContext", "ShadowContext"}) weaver.add(CORE + "impl/" + context, "duplicate", "", DUPLICATED);
    }

    private static Class<?> type(Object of, String name) throws ClassNotFoundException {
        return Class.forName("io.vertx.core." + name, false, of.getClass().getClassLoader());
    }

    /** Something for Vert.x to call. */
    private abstract static class Handler implements InvocationHandler {
        /** Methods, each with what has it and its arguments. */
        private final List<Object[]> next = new ArrayList<Object[]>();

        abstract void handle(Object event) throws Throwable;

        /** Something to call after `handle(event)`, whatever has become of that: the app waits for it. */
        Handler then(Object of, String name, Object... args) throws Exception {
            Method method = Its.methodFor(of, name, args);
            Its.open(method);
            next.add(new Object[] {method, of, args});
            return this;
        }

        Object in(Object vertx) throws Exception {
            Class<?> type = type(vertx, "Handler");
            return Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, this);
        }

        @Override
        public Object invoke(Object self, Method method, Object[] args) {
            String name = method.getName();
            if (name.equals("equals")) return self == args[0];
            if (name.equals("hashCode")) return System.identityHashCode(self);
            if (name.equals("toString")) return "netbridge";
            try {
                handle(args[0]);
            } catch (Throwable error) {
                Quiet.trouble(error);
            }
            for (Object[] one : next) {
                try {
                    ((Method) one[0]).invoke(one[1], (Object[]) one[2]);
                } catch (Throwable error) {
                    Quiet.trouble(error);
                }
            }
            return null;
        }
    }

    /** The app has a connection for its request, or can't have one. */
    private static final class Connected extends Handler {
        private final Asked asked;

        Connected(Asked asked) {
            this.asked = asked;
        }

        @Override
        void handle(Object result) throws Throwable {
            if ((Boolean) Its.call(result, "failed")) asked.call.fail((Throwable) Its.call(result, "cause"));
            else if (Its.isA(Its.call(result, "result"), "io.vertx.core.http.HttpClientRequest")) ASKED.put(streamOf(Its.call(result, "result")), asked);
        }
    }

    /** The one that a connection knows. There can be others around it. */
    private static Object streamOf(Object request) throws Exception {
        Object stream = Its.get(request, "stream");
        while (true) {
            String name = stream.getClass().getSimpleName();
            // In 4.0 it has a shorter name.
            if (name.equals("UpgradingStream")) stream = Its.get(stream, stream.getClass().getName().contains("Upgraded") && !hasField(stream, "upgradingStream") ? "stream" : "upgradingStream");
            else if (name.equals("DelegatingStream") || name.startsWith("StatisticsGathering")) stream = Its.get(stream, "delegate");
            else return stream;
        }
    }

    private static boolean hasField(Object of, String name) {
        try {
            Its.field(of.getClass(), name);
            return true;
        } catch (NoSuchFieldException error) {
            return false;
        }
    }

    private static Asked askedBy(Object request) throws Exception {
        return ASKED.get(streamOf(request));
    }

    /** Hear of it before the app does, which may have said already what is to happen then. */
    private static void listen(Object future, Asked asked) throws Exception {
        Object handler = new Connected(asked).in(future);
        // Its own methods have this lock too.
        synchronized (future) {
            // One that is over already has none.
            Object others = hasField(future, "listener") ? Its.get(future, "listener") : null;
            if (others != null) Its.set(future, "listener", null);
            try {
                Its.call(future, "onComplete", handler);
            } finally {
                if (others != null) Its.call(future, "addListener", others);
            }
        }
    }

    private static String originOf(boolean isSecure, String host, int port) {
        String name = host.indexOf(':') < 0 || host.startsWith("[") ? host : "[" + host + "]";
        return (isSecure ? "https://" : "http://") + name + (port == (isSecure ? 443 : 80) ? "" : ":" + port);
    }

    private static final String ABSOLUTE = "(?i)https?://.*";

    /** Null if it is one of ours. `canDivert`: whether the connection is still to be chosen. */
    private static Asked ask(Object options, boolean isSecure, String host, int port, boolean canDivert, boolean isSocket) throws Exception {
        if (Link.isOwn(host, port)) return null;
        String method = isSocket ? "GET" : Its.call(options, "getMethod").toString(), path = (String) Its.call(options, "getURI"), origin = originOf(isSecure, host, port);
        String url = path.matches(ABSOLUTE) ? path : origin + (path.startsWith("/") ? "" : "/") + path;
        List<Message> stack = Lines.ofApp();
        if (stack.isEmpty() && STACK.get() != null) stack = STACK.get();
        Call parent = Context.inbound();
        Rule rule = isSocket ? null : Rule.of(method, url);
        if (rule != null && rule.action.equals("response") && !canDivert) rule = null;
        Message more = new Message().add("stack", stack);
        if (rule != null) more.add("mocked", rule.id).add("mockAction", rule.action);
        Object headers = Its.call(options, "getHeaders");
        Call call = new Call(method, url, headers == null ? new Headers() : Netty.headersIn(headers, false), parent, more);
        Asked asked = new Asked(call, parent, rule, stack, origin, path);
        if (rule != null && !rule.isDiverted() && rule.delay > 0) {
            asked.isLate = true;
            call.hold();
        }
        return asked;
    }

    /** `getHost()` and such, if the app has set it, or what the client has for that. */
    private static Object option(Object options, String name, Object other) throws Exception {
        Object value = Its.call(options, name);
        return value == null ? other : value;
    }

    /** `ofClient`: its options. The newest version has them in fields of its own. */
    private static Object fallback(Object client, String option, String field) throws Exception {
        return hasField(client, field) ? Its.get(client, field) : Its.call(Its.get(client, "options"), option);
    }

    private static boolean isSecure(Object options, Object client) throws Exception {
        return (Boolean) option(options, "isSsl", fallback(client, "isSsl", "defaultSsl"));
    }

    private static Object addressOfCollector(Object of) throws Exception {
        return type(of, "net.SocketAddress").getMethod("inetSocketAddress", int.class, String.class).invoke(null, Link.PORT, "127.0.0.1");
    }

    /** What the app has asked for, but from the collector. */
    private static Object toCollector(Object options) throws Exception {
        Object copy = Its.create(type(options, "http.RequestOptions"), options);
        Its.call(copy, "setServer", addressOfCollector(options));
        Its.call(copy, "setSsl", false);
        if (Its.has(copy, "setProxyOptions", 1)) Its.call(copy, "setProxyOptions", (Object) null);
        return copy;
    }

    /** `doRequest(options, promise)`, or `doRequest(…, server, port, host, options)`, which returns a Future. */
    private static final class Requested extends Hook {
        private final boolean returnsFuture;

        Requested(boolean returnsFuture) {
            this.returnsFuture = returnsFuture;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            int last = args.length - 1;
            Object options = args[returnsFuture ? last : 0], server = returnsFuture ? args[last - 3] : Its.call(options, "getServer");
            if (returnsFuture && args[0] != null && args[0].getClass().getSimpleName().startsWith("Quic")) {
                Unseen.tell("the client of Vert.x (HTTP/3)");
                return null;
            }
            String host = (String) (returnsFuture ? args[last - 1] : option(options, "getHost", server == null ? null : Its.call(server, "host")));
            Integer port = (Integer) (returnsFuture ? args[last - 2] : Its.call(options, "getPort"));
            if (host == null) host = returnsFuture ? "localhost" : (String) Its.call(Its.get(self, "options"), "getDefaultHost");
            if (port == null) port = returnsFuture ? 80 : (Integer) Its.call(Its.get(self, "options"), "getDefaultPort");
            Asked asked = ask(options, isSecure(options, self), host, port, true, false);
            if (asked == null) return null;
            if (!returnsFuture) listen(args[1], asked);
            if (!asked.isDiverted()) return asked;
            try {
                if (asked.rule.action.equals("fail")) {
                    Object promise = returnsFuture ? Its.call(Its.call(Its.get(self, "vertx"), "getOrCreateContext"), "promise") : args[1];
                    if (returnsFuture) listen(Its.call(promise, "future"), asked);
                    failLater(returnsFuture ? Its.get(self, "vertx") : Its.call(Its.call(promise, "context"), "owner"), promise, asked.rule, options, host + ":" + port);
                    return new Result(returnsFuture ? Its.call(promise, "future") : null);
                }
                Object there = returnsFuture ? addressOfCollector(options) : null;
                args[returnsFuture ? last : 0] = toCollector(options);
                if (returnsFuture) args[last - 3] = there;
                IS_DIVERTED.set(true);
                return asked;
            } catch (Throwable error) {
                asked.rule = null;
                throw error;
            }
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            IS_DIVERTED.remove();
            if (state != null && returnsFuture) listen(result, (Asked) state);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            IS_DIVERTED.remove();
            if (state != null) ((Asked) state).call.fail(error);
        }
    }

    /** An error in place of a connection, as the rule wants it, or one that says the app doesn't wait for that long. */
    private static void failLater(Object vertx, Object promise, Rule rule, Object options, String server) throws Exception {
        long limit = Its.has(options, "getConnectTimeout", 0) ? (Long) Its.call(options, "getConnectTimeout") : -1;
        if (limit < 0) limit = (Long) Its.call(options, "getTimeout");
        Throwable error = limit > 0 && limit < rule.delay ? timeout(options, "The timeout of " + limit + " ms has been exceeded when getting a connection to " + server) : rule.refused();
        // As with a real one, the app isn't told of it before this method returns.
        long wait = Math.max(1, limit > 0 ? Math.min(limit, rule.delay) : rule.delay);
        Its.call(vertx, "setTimer", wait, new Handler() {
            @Override
            void handle(Object event) {
                // There is nothing to tell.
            }
        }.then(promise, "tryFail", error).in(vertx));
    }

    private static Throwable timeout(Object of, String text) throws Exception {
        for (String place : new String[] {"impl.", "http.impl."}) {
            try {
                return (Throwable) Its.create(type(of, place + "NoStackTraceTimeoutException"), text);
            } catch (ClassNotFoundException error) {
                // It has moved in 4.5.
            }
        }
        return new TimeoutException(text);
    }

    /** `request(context, options)` on a connection that the app has opened itself. */
    private static final Hook REQUESTED_THERE = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object there = Its.call(self, "remoteAddress");
            String host = (String) option(args[1], "getHost", there == null ? "localhost" : Its.call(there, "host"));
            Integer port = (Integer) option(args[1], "getPort", there == null ? 80 : Its.call(there, "port"));
            Asked asked = ask(args[1], (Boolean) Its.call(self, "isSsl"), host, port, false, false);
            if (asked == null || !asked.isDiverted()) return asked;
            try {
                Object promise = Its.call(args[0], "promise"), future = Its.call(promise, "future");
                listen(future, asked);
                failLater(Its.call(args[0], "owner"), promise, asked.rule, args[1], host + ":" + port);
                return new Result(future);
            } catch (Throwable error) {
                asked.rule = null;
                throw error;
            }
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            if (state != null) listen(result, (Asked) state);
            return result;
        }
    };

    /** `getProtocolVersion()` of the client's options */
    private static final Hook PROTOCOL = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            return IS_DIVERTED.get() == null ? result : result.getClass().getField("HTTP_1_1").get(null);
        }
    };

    /** `getProxyOptions()` of those, and `computeProxyOptions(options, server)` */
    private static final Hook PROXY = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            return IS_DIVERTED.get() == null ? result : null;
        }
    };

    /** `connect(context, server, authority, params, metrics)` */
    private static final Hook CONNECTS = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            if (!Link.isOwn((String) Its.call(args[1], "host"), (Integer) Its.call(args[1], "port"))) return null;
            Object only = type(args[1], "http.HttpVersion").getField("HTTP_1_1").get(null);
            args[3] = Its.create(args[3].getClass(), Collections.singletonList(only), null, null, false);
            return null;
        }
    };

    /** `webSocket(…, options, promise)` */
    private static final class Socket extends Hook {
        private final int at;

        Socket(int at) {
            this.at = at;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object options = args[at], server = Its.call(options, "getServer");
            Object client = Its.get(self, "options");
            String host = (String) option(options, "getHost", server == null ? Its.call(client, "getDefaultHost") : Its.call(server, "host"));
            Integer port = (Integer) option(options, "getPort", server == null ? Its.call(client, "getDefaultPort") : Its.call(server, "port"));
            Asked asked = ask(options, (Boolean) option(options, "isSsl", Its.call(client, "isSsl")), host, port, false, true);
            if (asked == null) return null;
            listen(Its.call(args[at + 1], "future"), asked);
            ASKED.put(args[at + 1], asked);
            ASKED.put(options, asked);
            return asked;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state != null) ((Asked) state).call.fail(error);
        }
    }

    /** `connect(context, options, promise)`, which has a promise of its own. */
    private static final Hook SOCKET_CONNECTS = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Asked asked = ASKED.remove(args[1]);
            if (asked != null) ASKED.put(args[2], asked);
            return null;
        }
    };

    /** `toWebSocket(…, promise)` */
    private static final Hook SOCKET_BEGUN = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            begin(self, ASKED.remove(args[args.length - 1]));
            return null;
        }
    };

    /** What goes out next on this connection is that. There is an answer for each, also for one that isn't to be shown. */
    private static void begin(Object connection, Netty.Exchange exchange) throws Exception {
        Netty.expectNext(Its.call(connection, "channel"), exchange == null ? new Netty.Exchange(null, null, null) : exchange);
    }

    /** `beginRequest(stream, head, …)` of a connection with HTTP/1.1 */
    private static final Hook BEGUN = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            begin(self, ASKED.get(args[0]));
            return null;
        }
    };

    /** `init(stream)` or `init(id, …)` of a stream in one with HTTP/2, whose headers are about to go out. */
    private static final Hook STREAM_BEGUN = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Asked asked = ASKED.get(self);
            if (asked == null) return null;
            int id = (Integer) (args[0] instanceof Integer ? args[0] : Its.call(args[0], "id"));
            Http2.expect(Its.call(Its.get(self, hasField(self, "conn") ? "conn" : "connection"), "channel"), id, asked);
            return null;
        }
    };

    /** `checkLifecycle()`, which closes a connection that isn't to be used again. The collector has said so, but only to us. */
    private static final Hook DONE = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object there = Its.call(Its.call(self, "channel"), "remoteAddress");
            if (!(there instanceof InetSocketAddress) || !Link.isOwn(((InetSocketAddress) there).getHostString(), ((InetSocketAddress) there).getPort())) return null;
            Its.set(self, hasField(self, "wantClose") ? "wantClose" : "close", true);
            return null;
        }
    };

    /** `handleClosed()`, or a method with an error for all of a connection, or with the number of a stream in front of it. */
    private static final Hook BROKEN = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(self, "channel");
            String error = args.length == 0 ? "HttpClosedException: Connection was closed" : Call.describe((Throwable) args[args.length - 1]);
            if (args.length == 2) {
                Http2.fail(channel, (Integer) args[0], error);
                return null;
            }
            Netty.fail(channel, error);
            Http2.fail(channel, error);
            return null;
        }
    };

    /** `reset(…, reason)`: the app has enough, or time is up. */
    private static final Hook RESET = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Asked asked = askedBy(self);
            Object reason = args[args.length - 1];
            if (asked == null) return null;
            if (reason instanceof TimeoutException) asked.call.fail((Throwable) reason);
            else asked.drop();
            return null;
        }
    };

    /** `handleResponse(response)`. If a rule holds that back, time goes on for the app, and may be up before it gets it. */
    private static final Hook ANSWERED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Asked asked = askedBy(self);
            if (asked == null || !asked.isLate) return null;
            asked.isLate = false;
            Object vertx = Its.call(Its.get(self, "context"), "owner");
            // What has come in by then is passed on after that.
            Object later = new Released(asked).then(args[0], "resume").then(self, "handleResponse", args[0]).in(vertx);
            Its.call(vertx, "setTimer", (long) asked.rule.delay, later);
            Its.call(args[0], "pause");
            asked.isWaiting = true;
            return new Result(null);
        }
    };

    private static final class Released extends Handler {
        private final Asked asked;

        Released(Asked asked) {
            this.asked = asked;
        }

        @Override
        void handle(Object event) {
            asked.isWaiting = false;
            asked.call.release();
        }
    }

    /** `handleClosed()` of version 5, once all of the response is there. The time that the app has given it would no longer be up. */
    private static final Hook RECEIVED_ALL = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Asked asked = askedBy(self);
            return asked != null && asked.isWaiting ? new Result(null) : null;
        }
    };

    /** `handleResponse(promise, response, timeout)`, which makes another call if the response is a redirect. */
    private static final Hook FOLLOWED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Asked asked = askedBy(self);
            if (asked != null) STACK.set(asked.stack);
            return null;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            STACK.remove();
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            STACK.remove();
        }
    };

    /** `absoluteURI()`: the app has asked for one with TLS, which the collector doesn't have. */
    private static final Hook URL = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Asked asked = askedBy(self);
            return asked == null || !asked.isDiverted() || !asked.origin.startsWith("https:") ? result : ((String) result).replaceFirst("^http:", "https:");
        }
    };

    /** `handleMessage(message)` of a server. If that is a request, the context for it is made in there. */
    private static final Hook RECEIVED = new Netty.Passing() {
        @Override
        Object before(Object self, Object[] args) {
            Call request = Netty.requestIn(args[0]);
            return request == null ? null : Context.during(request);
        }
    };

    /** `duplicate()` returns one more context, for something that happens in this one. */
    private static final Hook DUPLICATED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            Call inbound = Context.inbound();
            if (inbound == null) inbound = BY_CONTEXT.get(self);
            if (inbound != null) BY_CONTEXT.put(result, inbound);
            return result;
        }
    };

    /** `beginDispatch(context)`, or without it as a method of the context: what follows runs in there. */
    private static final class Begins extends Hook {
        private final boolean isArgument;

        Begins(boolean isArgument) {
            this.isArgument = isArgument;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            Call inbound = BY_CONTEXT.get(isArgument ? args[0] : self);
            ArrayDeque<Object> parts = PARTS.get();
            if (parts == null) PARTS.set(parts = new ArrayDeque<Object>());
            parts.push(inbound == null ? NOTHING : Context.during(inbound));
            return result;
        }
    }

    /** `endDispatch(previous)` */
    private static final Hook ENDS = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            ArrayDeque<Object> parts = PARTS.get();
            Object part = parts == null ? null : parts.poll();
            if (part != null && part != NOTHING) Context.goBack(part);
            return null;
        }
    };
}
