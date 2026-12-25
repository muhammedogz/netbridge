package netbridge;

import java.lang.reflect.Method;
import java.net.Proxy;
import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * The client of Micronaut from 4.7 on, also behind the interfaces that an app declares with `@Client`. Each request that
 * goes out is a call, and so is a redirect. Of older ones Netty tells, without the lines of the app.
 */
final class Micronaut {
    private static final String PACKAGE = "io/micronaut/http/client/", NETTY = PACKAGE + "netty/", REQUEST = "(Lio/micronaut/http/HttpRequest;", FLOW = "io.micronaut.core.execution.ExecutionFlow", CLOSED = "ResponseClosedException: Connection closed before response was received";

    /** Where the app has asked for a call. */
    private static final class Origin {
        final List<Message> stack = Lines.ofApp();
        final Call parent = Context.inbound();
    }

    /** By the request of the app, or the one that the client makes for a redirect. */
    private static final Attached<Origin> ORIGINS = new Attached<Origin>();
    /** By the connection that it has got for it. The app may send one request several times at once. */
    private static final Attached<Netty.Asked> BY_CONNECTION = new Attached<Netty.Asked>();
    /** By the request as Netty gets it. */
    private static final Attached<Netty.Asked> BY_SENT = new Attached<Netty.Asked>();
    /** By what the client waits for, so that it can be told if the app doesn't want to anymore. */
    private static final Attached<Netty.Asked> BY_FLOW = new Attached<Netty.Asked>();
    /** The client and the call, while it asks for a connection. */
    private static final ThreadLocal<Object[]> CONNECTING = new ThreadLocal<Object[]>();
    /** The request that a method of the client has been called with, which is about to call others with it. */
    private static final ThreadLocal<Object> ENTERED = new ThreadLocal<Object>();

    private Micronaut() {
    }

    static void addTo(Weaver weaver) {
        // From 5.3 on the last one has what all clients of Micronaut have in common.
        for (String client : new String[] {NETTY + "DefaultHttpClient", NETTY + "NettyHttpClient", PACKAGE + "AbstractHttpClient"}) {
            for (String method : new String[] {"exchange", "exchangeStream", "dataStream", "jsonStream", "eventStream", "proxy"}) weaver.add(client, method, ")Lorg/reactivestreams/Publisher;", ENTRY);
            weaver.add(client, "resolveRedirectURI", REQUEST, REDIRECTED);
        }
        weaver.add(NETTY + "DefaultHttpClient", "sendRequestWithRedirectsNoFilter", "", ASKED)
            .add(NETTY + "NettyHttpClient", "sendRequestWithRedirectsNoFilter", "", ASKED)
            .add(NETTY + "NettyHttpClient", "send", "(Lio/micronaut/core/propagation/PropagatedContext;", ASKED)
            .add(NETTY + "DefaultHttpClient", "sendRawRequest", "", SENT)
            .add(NETTY + "NettyHttpClient", "sendRawRequest", "", SENT)
            .add(NETTY + "NettyHttpClient", "resendOnNewConnection", "", SENT_AGAIN)
            .add(NETTY + "ConnectionManager", "connect", "", CONNECTS)
            .add(PACKAGE + "HttpClientConfiguration", "resolveProxy", "(ZLjava/lang/String;I)", PROXY)
            .add("io/micronaut/core/execution/DelayedExecutionFlowImpl", "cancel", "", CANCELLED);
    }

    /** That of a request, or of the one it was made from. */
    private static Origin originOf(Object request) throws Exception {
        for (Object one = request; one != null; one = Its.has(one, "getDelegate", 0) ? Its.call(one, "getDelegate") : null) {
            Origin origin = ORIGINS.get(one);
            if (origin != null) return origin;
        }
        return null;
    }

    /** What the app calls, with the request. Others of that name don't return a Publisher, and are called once somebody wants the answer. */
    private static final Hook ENTRY = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            if (ENTERED.get() == args[0]) return null;
            Object[] outer = {ENTERED.get()};
            ORIGINS.put(args[0], new Origin());
            ENTERED.set(args[0]);
            return outer;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            if (state != null) ENTERED.set(((Object[]) state)[0]);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state != null) ENTERED.set(((Object[]) state)[0]);
        }
    };

    /** `resolveRedirectURI(request, redirect)` */
    private static final Hook REDIRECTED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Origin origin = args[0] == null ? null : originOf(args[0]);
            if (origin != null) ORIGINS.put(args[1], origin);
            return null;
        }
    };

    /** The request of Netty, from 5.3 on */
    private static Object sentIn(Object[] args) {
        for (Object arg : args) {
            if (arg != null && Its.isA(arg, "io.netty.handler.codec.http.HttpRequest")) return arg;
        }
        return null;
    }

    /** The last one of these, which is the request that goes out. In 4.7 there is one before it for which the app makes this call. */
    private static Object requestIn(Object[] args) {
        for (int i = args.length - 1; i >= 0; i--) {
            if (args[i] != null && Its.isA(args[i], "io.micronaut.http.HttpRequest")) return args[i];
        }
        return null;
    }

    private static void begin(Netty.Asked asked, Object request, String actions) throws Exception {
        Headers headers = new Headers();
        for (Object header : (Iterable<?>) Its.call(request, "getHeaders")) {
            for (Object value : (List<?>) ((Map.Entry<?, ?>) header).getValue()) headers.add((String) ((Map.Entry<?, ?>) header).getKey(), value);
        }
        asked.begin((String) Its.call(request, "getMethodName"), Its.call(request, "getUri").toString(), headers, actions);
    }

    /** `sendRequestWithRedirectsNoFilter(…)`, or `send(…)` from 5.3 on. Both return what the client waits for. */
    private static final Hook ASKED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object request = requestIn(args), versions = Its.get(Its.get(self, "connectionManager"), "httpVersion");
            if ((Boolean) Its.call(versions, "isHttp3")) {
                Unseen.tell("the client of Micronaut with HTTP/3");
                return null;
            }
            Origin origin = originOf(request);
            if (origin == null) origin = new Origin();
            Netty.Asked asked = new Netty.Asked(CLOSED, origin.stack, origin.parent);
            // To HTTP/2 the collector has no answer.
            begin(asked, request, String.valueOf(Its.call(versions, "getPlaintextMode")).startsWith("H2") ? "delay fail" : Netty.ALL);
            if (asked.exchange == null) return null;
            if (asked.isDiverted()) {
                if (asked.exchange.rule.action.equals("fail")) {
                    try {
                        return new Result(watched(refused(self, args, asked.exchange.rule), asked));
                    } catch (Throwable error) {
                        asked.exchange.rule = null;
                        throw error;
                    }
                }
            }
            CONNECTING.set(new Object[] {self, asked});
            return asked;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object flow) throws Throwable {
            if (state == null) return flow;
            CONNECTING.remove();
            return watched(flow, (Netty.Asked) state);
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state == null) return;
            CONNECTING.remove();
            ((Netty.Asked) state).exchange.call.fail(error);
        }
    };

    /** It ends with the error that the rule wants, once it is time for that. */
    private static Object refused(Object client, Object[] args, Rule rule) throws Exception {
        ClassLoader loader = client.getClass().getClassLoader();
        Object connections = Its.get(client, "connectionManager"), flow, later;
        Object error = Its.create(Class.forName("io.micronaut.http.client.exceptions.HttpClientException", false, loader), "Connect Error: " + rule.refused().getMessage(), rule.refused());
        if (isFlow(args)) {
            flow = later = Class.forName("io.micronaut.core.execution.DelayedExecutionFlow", false, loader).getMethod("create").invoke(null);
            new Netty.Later(later, "completeExceptionally", error).in(Its.get(connections, "group"), rule.delay);
        } else {
            later = Class.forName("reactor.core.publisher.Sinks", false, loader).getMethod("one").invoke(null);
            flow = Its.call(later, "asMono");
            new Netty.Later(later, "tryEmitError", error).in(Its.get(connections, "group"), rule.delay);
        }
        return flow;
    }

    /** 4.7 has a Mono instead. */
    private static boolean isFlow(Object[] args) {
        return args[0] != null && Its.isA(args[0], "io.micronaut.core.propagation.PropagatedContext");
    }

    private static Object watched(Object flow, Netty.Asked asked) throws Exception {
        Told told = new Told(asked);
        if (Its.has(flow, "doOnCancel", 1)) return Its.call(Its.call(flow, "doOnError", told), "doOnCancel", told);
        told.error = Class.forName(FLOW, false, flow.getClass().getClassLoader()).getMethod("error", Throwable.class);
        BY_FLOW.put(flow, asked);
        return Its.call(flow, "onErrorResume", told);
    }

    /** Hears what has become of a call. */
    private static final class Told implements Function<Throwable, Object>, Consumer<Throwable>, Runnable {
        private final Netty.Asked asked;
        /** Makes a flow that ends with an error. */
        Method error;

        Told(Netty.Asked asked) {
            this.asked = asked;
        }

        @Override
        public Object apply(Throwable error) {
            accept(error);
            try {
                return this.error.invoke(null, error);
            } catch (Exception impossible) {
                throw new IllegalStateException(error);
            }
        }

        @Override
        public void accept(Throwable error) {
            try {
                // It has got an answer, and makes an error of that.
                if (!error.getClass().getSimpleName().equals("HttpClientResponseException")) asked.exchange.call.fail(error);
            } catch (Throwable trouble) {
                Quiet.trouble(trouble);
            }
        }

        /** The app doesn't want it anymore. */
        @Override
        public void run() {
            try {
                asked.exchange.drop();
            } catch (Throwable trouble) {
                Quiet.trouble(trouble);
            }
        }
    }

    /** The app doesn't want an answer anymore, or the time for that is up. Once there is one, this is over, and what is left of the body is another matter. */
    private static final Hook CANCELLED = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Netty.Asked asked = BY_FLOW.get(self);
            if (asked == null || asked.exchange.call.isAnswered()) return null;
            for (StackTraceElement by : new Throwable().getStackTrace()) {
                if (by.getClassName().equals(FLOW) && by.getMethodName().contains("timeout")) asked.exchange.call.fail("ReadTimeoutException: Read Timeout", null);
            }
            asked.exchange.drop();
            return null;
        }
    };

    /** `resolveProxy(isSecure, host, port)` */
    private static final Hook PROXY = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            return Link.isOwn((String) args[1], (Integer) args[2]) ? new Result(Proxy.NO_PROXY) : null;
        }
    };

    /** `connect(key, …)`, where the key has the address of the server */
    private static final Hook CONNECTS = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object[] connecting = CONNECTING.get();
            if (connecting == null) return null;
            // It calls others that have this name.
            CONNECTING.remove();
            if (((Netty.Asked) connecting[1]).isDiverted()) args[0] = Its.create(args[0].getClass(), connecting[0], URI.create("http://127.0.0.1:" + Link.PORT));
            return connecting[1];
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object connection) throws Throwable {
            return state == null ? connection : Its.call(connection, "map", new Connected((Netty.Asked) state));
        }
    };

    /** Hears which connection it is. */
    private static final class Connected implements Function<Object, Object> {
        private final Netty.Asked asked;

        Connected(Netty.Asked asked) {
            this.asked = asked;
        }

        @Override
        public Object apply(Object connection) {
            try {
                BY_CONNECTION.put(connection, asked);
            } catch (Throwable trouble) {
                Quiet.trouble(trouble);
            }
            return connection;
        }
    }

    /** `sendRawRequest(…, connection, request, …)`, once there is one */
    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object connection = args[0] != null && Its.has(args[0], "taint", 0) ? args[0] : args[1], channel = Its.get(connection, "channel");
            Netty.Asked asked = BY_CONNECTION.remove(connection);
            if (asked == null || asked.exchange == null) {
                Netty.expect(channel, null);
                return null;
            }
            Netty.Exchange exchange = asked.exchange;
            asked.isSent = true;
            Object sent = sentIn(args);
            if (sent != null) BY_SENT.put(sent, asked);
            // The next one is not to get this connection.
            if (exchange.isDiverted()) exchange.whenDone = new Netty.Later(connection, "taint");
            Netty.expect(channel, exchange);
            if (channel.getClass().getName().contains(".quic.")) exchange.call.fail("netbridge doesn't see what comes back over HTTP/3", null);
            else if (exchange.isLate) Netty.hold(channel, exchange);
            return asked;
        }
    };

    /** `resendOnNewConnection(…, request, …)`: the server has closed the one that this went to. */
    private static final Hook SENT_AGAIN = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Asked asked = BY_SENT.get(sentIn(args));
            if (asked == null) return null;
            begin(asked, requestIn(args), "delay");
            CONNECTING.set(new Object[] {self, asked});
            return asked;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            if (state != null) CONNECTING.remove();
            return result;
        }
    };
}
