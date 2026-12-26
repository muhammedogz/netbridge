package netbridge;

import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;
import java.util.function.BiConsumer;

/**
 * The client on Netty that the async clients of the AWS SDK for Java 2 use by themselves. Each attempt of the SDK is a call,
 * and gets a connection from the pool for its server. The rest is up to Netty.
 */
final class Aws {
    private static final String NETTY = "software/amazon/awssdk/http/nio/netty/", CLIENT = NETTY + "NettyNioAsyncHttpClient", EXECUTOR = NETTY + "internal/NettyRequestExecutor";
    /** By what the client has for each call. */
    private static final Attached<Netty.Exchange> BY_CONTEXT = new Attached<Netty.Exchange>();
    /** Set while the client looks for the pool of a call that the collector answers. */
    private static final ThreadLocal<Boolean> IS_DIVERTED = new ThreadLocal<Boolean>();

    private Aws() {
    }

    static void addTo(Weaver weaver) {
        weaver.add(CLIENT, "createRequestContext", "(Lsoftware/amazon/awssdk/http/async/AsyncExecuteRequest;)", ASKED)
            .add(CLIENT, "poolKey", "", POOL)
            .add(EXECUTOR, "execute", "()", EXECUTED)
            .add(EXECUTOR, "createExecutionFuture", "", PROMISED)
            .add(EXECUTOR, "createExecuteFuture", "", PROMISED)
            .add(EXECUTOR, "makeRequest", "()", SENT)
            .add(NETTY + "internal/http2/HttpToHttp2OutboundAdapter", "write", "", Netty.SENT_AS_HTTP2)
            .add(NETTY + "internal/http2/Http2ToHttpInboundAdapter", "channelRead0", "", Netty.PASSED_ON)
            .add(NETTY + "internal/nrs/HttpStreamsHandler", "channelRead", "", RECEIVED)
            // The same in older versions, from a library.
            .add("com/typesafe/netty/http/HttpStreamsHandler", "channelRead", "", RECEIVED);
    }

    /** `createRequestContext(request)` */
    private static final Hook ASKED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            // The SDK also comes as one big jar, with a Netty of its own in it.
            if (!Its.method(Class.forName(NETTY.replace('/', '.') + "internal.RequestContext", false, self.getClass().getClassLoader()), "eventLoopGroup", 0).getReturnType().getName().startsWith("io.netty.")) {
                Unseen.tell("the AWS SDK's async client");
                return null;
            }
            Object request = Its.call(args[0], "request");
            Headers headers = new Headers();
            for (Map.Entry<?, ?> header : ((Map<?, ?>) Its.call(request, "headers")).entrySet()) {
                for (Object value : (List<?>) header.getValue()) headers.add((String) header.getKey(), value);
            }
            // To HTTP/2 the collector has no answer.
            boolean isHttp2 = "HTTP2".equals(String.valueOf(Its.get(Its.get(self, "pools"), "protocol")));
            Netty.Exchange exchange = Netty.begin(Its.call(request, "method").toString(), Its.call(request, "getUri").toString(), headers, Lines.ofApp(), Context.inbound(), isHttp2 ? "delay fail" : Netty.ALL);
            if (exchange != null && exchange.isDiverted() && !exchange.rule.action.equals("fail")) IS_DIVERTED.set(true);
            return exchange;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object context) {
            IS_DIVERTED.remove();
            if (state != null) BY_CONTEXT.put(context, (Netty.Exchange) state);
            return context;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            IS_DIVERTED.remove();
            if (state != null) ((Netty.Exchange) state).call.fail(error);
        }
    };

    /** `poolKey(request)`: the first part of its url */
    private static final Hook POOL = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            return IS_DIVERTED.get() == null ? null : new Result(URI.create("http://127.0.0.1:" + Link.PORT));
        }
    };

    private static Netty.Exchange exchangeOf(Object executor) throws Exception {
        return BY_CONTEXT.get(Its.get(executor, "context"));
    }

    private static long option(Object executor, String name) throws Exception {
        return ((Number) Its.call(Its.call(Its.get(executor, "context"), "configuration"), name)).longValue();
    }

    /** `execute()` returns a CompletableFuture. */
    private static final Hook EXECUTED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Exchange exchange = exchangeOf(self);
            if (exchange == null || !exchange.isDiverted() || !exchange.rule.action.equals("fail")) return null;
            try {
                CompletableFuture<Object> future = new CompletableFuture<Object>();
                future.whenComplete(new Told(exchange));
                long limit = option(self, "connectionAcquireTimeoutMillis");
                boolean isInTime = limit <= 0 || exchange.rule.delay < limit;
                Throwable error = isInTime ? exchange.rule.refused() : acquired(self, new TimeoutException("Acquire operation took longer then configured maximum time"));
                Netty.Later later = new Netty.Later(self, "reportFailure", error);
                Result result = new Result(future);
                Its.set(self, "executeFuture", future);
                later.in(Its.call(Its.get(self, "context"), "eventLoopGroup"), isInTime ? exchange.rule.delay : limit);
                return result;
            } catch (Throwable error) {
                exchange.rule = null;
                throw error;
            }
        }
    };

    /** Where `execute()` makes its future, before there is a connection: the time for an answer may be up before `execute()` has returned. */
    private static final Hook PROMISED = new Hook() {
        @Override
        @SuppressWarnings("unchecked")
        Object after(Object state, Object self, Object[] args, Object future) throws Throwable {
            Netty.Exchange exchange = exchangeOf(self);
            if (exchange != null) ((CompletableFuture<Object>) future).whenComplete(new Told(exchange));
            return future;
        }
    };

    /** What the client makes of an error if it gets no connection. */
    private static Throwable acquired(Object of, Throwable error) throws Exception {
        Class<?> utils = Class.forName(NETTY.replace('/', '.') + "internal.utils.NettyUtils", false, of.getClass().getClassLoader());
        for (String name : new String[] {"decorateAcquireFailure", "decorateException"}) {
            try {
                java.lang.reflect.Method method = Its.method(utils, name, name.equals("decorateException") ? 2 : 1);
                return (Throwable) (method.getParameterTypes().length == 1 ? Its.invoke(method, null, error) : Its.invoke(method, null, null, error));
            } catch (NoSuchMethodException older) {
                // It gets what the pool has said.
            }
        }
        return error;
    }

    /** Hears what has become of a call. */
    private static final class Told implements BiConsumer<Object, Throwable> {
        private final Netty.Exchange exchange;

        Told(Netty.Exchange exchange) {
            this.exchange = exchange;
        }

        @Override
        public void accept(Object nothing, Throwable error) {
            try {
                if (error == null) return;
                // The SDK has an exception of its own for a response that the app doesn't want to the end.
                if (error.getClass().getSimpleName().endsWith("CancellationException")) exchange.drop();
                else exchange.call.fail(error);
            } catch (Throwable trouble) {
                Quiet.trouble(trouble);
            }
        }
    }

    /** `makeRequest()`, once there is a connection */
    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Exchange exchange = exchangeOf(self);
            Object channel = Its.get(self, "channel");
            if (exchange == null) {
                Netty.expect(channel, null);
                return null;
            }
            if (exchange.isLate) {
                exchange.isLate = false;
                exchange.wasHeld = true;
                long limit = option(self, "readTimeoutMillis");
                boolean isInTime = limit <= 0 || exchange.rule.delay < limit;
                (isInTime ? new Netty.Later(self, "makeRequest") : Netty.readTimeout(channel)).in(Its.call(channel, "eventLoop"), isInTime ? exchange.rule.delay : limit);
                return NOTHING;
            }
            // The app may not want it anymore.
            if (exchange.wasHeld && ((CompletableFuture<?>) Its.get(self, "executeFuture")).isDone()) return NOTHING;
            Netty.expect(channel, exchange);
            return null;
        }
    };

    /** `channelRead(ctx, message)`, which gets the messages of HTTP/2 as if they were of HTTP/1.1 */
    private static final Hook RECEIVED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            // A stream has the connection as its parent.
            if (Its.isA(channel, "io.netty.handler.codec.http2.Http2StreamChannel")) Netty.received(channel, args[1], true);
            return null;
        }
    };
}
