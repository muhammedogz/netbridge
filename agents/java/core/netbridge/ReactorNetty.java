package netbridge;

import java.lang.reflect.Array;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.time.Duration;
import java.util.List;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * The client of Reactor Netty, from 1.0 on, and with it Spring's WebClient. It asks for a connection for each request that
 * goes out, also for a redirect, and puts the request together once it has one. The rest is up to Netty. And its server,
 * where that has requests wait for each other.
 */
final class ReactorNetty {
    /** Where the app has asked for a call. It is made whenever something subscribes to that, often far from there. */
    private static final class Origin {
        final List<Message> stack = Lines.ofApp();
        final Call parent = Context.inbound();
    }

    private static final String CLIENT = "reactor/netty/http/client/", CONNECT = CLIENT + "HttpClientConnect$";
    /** What the origin goes by in the context of Reactor. */
    private static final Object KEY = new Object() {
        @Override
        public String toString() {
            return "netbridge";
        }
    };
    /** By the handler that puts the request together. A redirect comes from the same one. */
    private static final Attached<Origin> ORIGINS = new Attached<Origin>();
    /** By that too, and by where the client reports how it goes. */
    private static final Attached<Netty.Exchange> BY_HANDLER = new Attached<Netty.Exchange>(), BY_SINK = new Attached<Netty.Exchange>();
    /** By what the server has for each request. */
    private static final Attached<Call> BY_OPERATIONS = new Attached<Call>();

    private ReactorNetty() {
    }

    static void addTo(Weaver weaver) {
        weaver.add("org/springframework/web/reactive/function/client/DefaultWebClient$DefaultRequestBodyUriSpec", "exchange", "()", ASKED)
            .add(CLIENT + "HttpConnectionProvider", "acquire", "", ACQUIRE)
            .add(CONNECT + "HttpClientHandler", "requestWithBody", "", CONNECTED)
            .add(CONNECT + "HttpIOHandlerObserver", "onStateChange", "", new Told(-1))
            .add(CONNECT + "MonoHttpConnect$ClientTransportSubscriber", "onError", "", new Told(0))
            .add(CONNECT + "HttpObserver", "onUncaughtException", "", new Told(1))
            .add("reactor/netty/channel/ChannelOperations", "onInboundError", "", FAILED)
            .add(CLIENT + "HttpClientOperations", "onInboundCancel", "", CANCELLED)
            .add("reactor/netty/http/server/HttpServerOperations", "onInboundNext", "", SERVED);
    }

    /** `exchange()` of a WebClient, which returns a Mono. */
    private static final Hook ASKED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object mono) throws Throwable {
            return Its.has(mono, "contextWrite", 1) ? Its.call(mono, "contextWrite", new Signed(new Origin())) : mono;
        }
    };

    /** Reactor calls this for the context of a call, which gets the origin. */
    private static final class Signed implements Function<Object, Object> {
        private final Origin origin;

        Signed(Origin origin) {
            this.origin = origin;
        }

        @Override
        public Object apply(Object context) {
            try {
                return with(context);
            } catch (Throwable error) {
                Quiet.trouble(error);
                return context;
            }
        }

        private Object with(Object context) throws Exception {
            return Its.call(context, "put", KEY, origin);
        }
    }

    private static Class<?> type(Object of, String name) throws Exception {
        return Class.forName(name, false, of.getClass().getClassLoader());
    }

    /** `acquire(config, observer, handler, resolver)` returns a Mono for the connection. */
    private static final Hook ACQUIRE = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object handler = args[2];
            if (handler == null || !handler.getClass().getName().endsWith("$HttpClientHandler")) return null;
            BY_HANDLER.remove(handler);
            Object uri = Its.get(handler, "toURI"), address = Its.call(uri, "getRemoteAddress");
            if (address instanceof InetSocketAddress && Link.isOwn(((InetSocketAddress) address).getHostString(), ((InetSocketAddress) address).getPort())) return null;
            Origin origin = (Origin) Its.call(Its.call(args[1], "currentContext"), "getOrDefault", KEY, null);
            if (origin == null) origin = ORIGINS.get(handler);
            if (origin == null) origin = new Origin();
            ORIGINS.put(handler, origin);
            // It may be asked for once, when the app starts, and made for many requests.
            Call parent = origin.parent == null || origin.parent.isOver() ? Context.inbound() : origin.parent;
            String method = Its.get(handler, "method").toString(), url = ((String) Its.call(uri, "toExternalForm")).replaceFirst("^ws", "http");
            Rule rule = Its.get(handler, "websocketClientSpec") == null ? Rule.of(method, url) : null;
            Message more = new Message().add("stack", origin.stack);
            if (rule != null) more.add("mocked", rule.id).add("mockAction", rule.action);
            Netty.Exchange exchange = new Netty.Exchange(new Call(method, url, Netty.headersIn(Its.get(handler, "defaultHeaders"), false), parent, more), parent, rule);
            BY_HANDLER.put(handler, exchange);
            Object sink = Its.get(Array.get(Its.get(args[1], "observers"), 0), "sink");
            BY_SINK.put(sink, exchange);
            Class<?> disposable = type(sink, "reactor.core.Disposable");
            Its.call(sink, "onDispose", Proxy.newProxyInstance(disposable.getClassLoader(), new Class<?>[] {disposable}, new Watching(exchange)));
            if (rule == null || !rule.isDiverted()) return exchange;
            if (rule.action.equals("fail")) return new Result(late(self, rule, handler, error(self, rule.refused())));
            args[0] = plain(args[0]);
            args[2] = new Supplier<SocketAddress>() {
                @Override
                public SocketAddress get() {
                    return new InetSocketAddress("127.0.0.1", Link.PORT);
                }
            };
            return exchange;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object mono) throws Throwable {
            Rule rule = state == null ? null : ((Netty.Exchange) state).rule;
            return rule == null || rule.isDiverted() ? mono : late(self, rule, args[2], mono);
        }
    };

    /** A Disposable that goes with the sink, which is over once the app has a response, or doesn't want one anymore. */
    private static final class Watching implements InvocationHandler {
        private final Netty.Exchange exchange;

        Watching(Netty.Exchange exchange) {
            this.exchange = exchange;
        }

        @Override
        public Object invoke(Object self, Method method, Object[] args) {
            String name = method.getName();
            if (name.equals("equals")) return self == args[0];
            if (name.equals("hashCode")) return System.identityHashCode(self);
            if (name.equals("toString")) return "netbridge";
            try {
                if (name.equals("dispose")) dispose();
            } catch (Throwable error) {
                Quiet.trouble(error);
            }
            // `isDisposed()`
            return method.getReturnType() == boolean.class ? false : null;
        }

        private void dispose() {
            if (!exchange.call.isAnswered()) exchange.drop();
        }
    }

    private static Object error(Object of, Throwable error) throws Exception {
        return type(of, "reactor.core.publisher.Mono").getMethod("error", Throwable.class).invoke(null, error);
    }

    /** The same Mono after the delay of the rule, or an error if the app doesn't wait for that long. */
    private static Object late(Object of, Rule rule, Object handler, Object mono) throws Exception {
        if (rule.delay <= 0) return mono;
        Duration delay = Duration.ofMillis(rule.delay), timeout = (Duration) Its.get(handler, "responseTimeout");
        if (timeout == null || delay.compareTo(timeout) < 0) return Its.call(mono, "delaySubscription", delay);
        return Its.call(error(of, (Throwable) type(of, "io.netty.handler.timeout.ReadTimeoutException").getField("INSTANCE").get(null)), "delaySubscription", timeout);
    }

    /** The collector talks HTTP/1.1, without TLS, and isn't behind a proxy. */
    private static Object plain(Object config) throws Exception {
        Object copy = Its.create(config.getClass(), config);
        for (String name : new String[] {"sslProvider", "proxyProvider", "proxyProviderSupplier"}) {
            try {
                Its.set(copy, name, null);
            } catch (NoSuchFieldException error) {
                // Older ones can't be asked for a proxy each time.
            }
        }
        Class<?> protocol = type(config, "reactor.netty.http.HttpProtocol");
        Object only = Array.newInstance(protocol, 1);
        Array.set(only, 0, protocol.getField("HTTP11").get(null));
        Its.call(copy, "protocols", only);
        return copy;
    }

    /** `requestWithBody(operations)` */
    private static final Hook CONNECTED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.expect(Its.call(args[0], "channel"), BY_HANDLER.get(self));
            return null;
        }
    };

    /** The client hears how it goes, and the app with it. */
    private static final class Told extends Netty.Passing {
        /** Where there is an error among the arguments, or -1. */
        private final int error;

        Told(int error) {
            this.error = error;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Exchange exchange = BY_SINK.get(Its.get(self, "sink"));
            if (exchange == null) return null;
            if (error >= 0) exchange.call.fail((Throwable) args[error]);
            return Context.during(exchange.parent);
        }
    }

    /**
     * `onInboundNext(ctx, message)` of the server hands a request to the app. One that has come in while the server was
     * still busy with the request before waits, and its turn is in the middle of what is done for that one.
     */
    private static final Hook SERVED = new Netty.Passing() {
        @Override
        Object before(Object self, Object[] args) {
            Call request = Netty.requestIn(args[1]);
            if (request != null) BY_OPERATIONS.put(self, request);
            else request = BY_OPERATIONS.get(self);
            return request == null ? null : Context.during(request);
        }
    };

    /** `onInboundError(error)`, while there is a response already. */
    private static final Hook FAILED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Exchange exchange = Netty.exchangeOn(Its.call(self, "channel"));
            if (exchange != null) exchange.call.fail((Throwable) args[0]);
            return null;
        }
    };

    /** `onInboundCancel()`: the app doesn't want the rest of the response. */
    private static final Hook CANCELLED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Exchange exchange = Netty.exchangeOn(Its.call(self, "channel"));
            if (exchange != null && exchange.call.isAnswered()) exchange.drop();
            return null;
        }
    };
}
