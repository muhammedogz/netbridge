package netbridge;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.util.Collections;
import java.util.Map;

/**
 * AsyncHttpClient, versions 2 and 3. It has one object for all that comes of a request of the app: redirects, answers to a
 * password that is asked for, and another try if the server closes the connection. Each of them is a call.
 */
final class AsyncHttp {
    private static final String CLIENT = "org/asynchttpclient/", SENDER = CLIENT + "netty/request/NettyRequestSender", FUTURE = CLIENT + "netty/NettyResponseFuture";
    private static final Attached<Netty.Asked> BY_FUTURE = new Attached<Netty.Asked>();
    /** Set while a request is on its way through `sendRequest`, where the object for it is made. */
    private static final ThreadLocal<Netty.Asked> ASKING = new ThreadLocal<Netty.Asked>();
    /** Set while the client has a new connection to the collector, and thinks that it is the one to the real backend. */
    private static final ThreadLocal<Boolean> IS_DIVERTED = new ThreadLocal<Boolean>();

    private AsyncHttp() {
    }

    static void addTo(Weaver weaver) {
        weaver.add(SENDER, "sendRequest", "(Lorg/asynchttpclient/Request;", ASKED)
            .add(SENDER, "newNettyResponseFuture", "", ATTACHED)
            .add(SENDER, "getOpenChannel", "", POOLED)
            .add(SENDER, "reuseOrDeferHttp2Connection", "", POOLED)
            .add(SENDER, "resolveAddresses", "", RESOLVED)
            .add(SENDER, "writeRequest", "", SENT)
            .add(SENDER, "sendHttp2Frames", "", SENT_AS_HTTP2)
            .add(SENDER, "abort", "(Lio/netty/channel/Channel;", ABORTED)
            .add(FUTURE, "abort", "", FAILED)
            .add(FUTURE, "cancel", "", CANCELLED)
            .add(CLIENT + "util/ProxyUtils", "getProxyServer", "", PROXY)
            .add(CLIENT + "netty/channel/NettyConnectListener", "onSuccess", "", CONNECTED)
            .add(CLIENT + "uri/Uri", "isSecured", "", IS_SECURE)
            .add(CLIENT + "netty/channel/ChannelManager", "isHttp2CleartextEnabled", "", IS_SECURE)
            .add(FUTURE, "setKeepAlive", "", KEPT);
    }

    /** Version 2.0 has no such place where it could be told where to connect to. */
    private static boolean canDivert(Object sender) {
        for (int count = 4; count < 6; count++) if (Its.has(sender, "resolveAddresses", count)) return true;
        return false;
    }

    private static void begin(Netty.Asked asked, Object request, boolean canDivert) throws Exception {
        String url = Its.call(Its.call(request, "getUri"), "toUrl").toString();
        boolean isSocket = url.startsWith("ws");
        Headers headers = new Headers();
        for (Object header : (Iterable<?>) Its.call(Its.call(request, "getHeaders"), "entries")) headers.add((String) ((Map.Entry<?, ?>) header).getKey(), ((Map.Entry<?, ?>) header).getValue());
        asked.begin((String) Its.call(request, "getMethod"), isSocket ? "http" + url.substring(2) : url, headers, !canDivert ? "delay" : isSocket ? "delay fail" : Netty.ALL);
    }

    /** `sendRequest(request, handler, future)`, the last of which is null for a new request of the app. */
    private static final Hook ASKED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Asked asked = args[2] == null ? new Netty.Asked("RemotelyClosedException: Remotely closed") : BY_FUTURE.get(args[2]), outer = ASKING.get();
            // The app may do more from in here, with a handler that is told of each step.
            if (asked != null) {
                begin(asked, args[0], canDivert(self));
                ASKING.set(asked);
            }
            return new Netty.Asked[] {asked, outer};
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object future) {
            goBack(state);
            return future;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            goBack(state);
            Netty.Asked asked = state == null ? null : ((Netty.Asked[]) state)[0];
            if (asked != null && asked.exchange != null) asked.exchange.call.fail(error);
        }

        private void goBack(Object state) {
            if (state != null) ASKING.set(((Netty.Asked[]) state)[1]);
        }
    };

    /** `newNettyResponseFuture(…)` */
    private static final Hook ATTACHED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object future) {
            Netty.Asked asked = ASKING.get();
            if (asked != null) BY_FUTURE.put(future, asked);
            return future;
        }
    };

    /** `getProxyServer(config, request)`: there is none on the way to the collector. */
    private static final Hook PROXY = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Netty.Asked asked = ASKING.get();
            return asked != null && asked.isDiverted() ? NOTHING : null;
        }
    };

    /** The one that a method has among its parameters. */
    private static Object futureIn(Object[] args) {
        for (Object arg : args) {
            if (arg != null && arg.getClass().getName().equals(FUTURE.replace('/', '.'))) return arg;
        }
        return null;
    }

    /** What looks for a connection to the real backend. */
    private static final Hook POOLED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object future = futureIn(args);
            Netty.Asked asked = future == null ? ASKING.get() : BY_FUTURE.get(future);
            if (asked == null || !asked.isDiverted()) return null;
            // It was kept for this request, and nobody else knows of it. In this way the client doesn't try again.
            if (future != null && (Boolean) Its.call(future, "isReuseChannel")) {
                Object channel = Its.call(future, "channel");
                if (channel != null) Its.call(Its.get(self, "channelManager"), "closeChannel", channel);
            }
            return NOTHING;
        }
    };

    /** `resolveAddresses(request, proxy, future, handler[, hasTimeout])` */
    private static final Hook RESOLVED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Asked asked = BY_FUTURE.get(args[2]);
            if (asked == null || !asked.isDiverted()) return null;
            Rule rule = asked.exchange.rule;
            try {
                Object promise = Its.call(Class.forName("io.netty.util.concurrent.ImmediateEventExecutor", false, self.getClass().getClassLoader()).getField("INSTANCE").get(null), "newPromise");
                Object uri = Its.call(args[0], "getUri");
                Netty.Later refusal = rule.action.equals("fail") ? new Netty.Later(promise, "tryFailure", rule.refused()) : null;
                Object loop = Its.call(Its.get(self, "channelManager"), "getEventLoopGroup");
                if (args.length < 5 || (Boolean) args[4]) Its.call(self, "scheduleRequestTimeout", args[2], InetSocketAddress.createUnresolved((String) Its.call(uri, "getHost"), (Integer) Its.call(uri, "getExplicitPort")));
                if (refusal != null) refusal.in(loop, rule.delay);
                else Its.call(promise, "setSuccess", Collections.singletonList(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), Link.PORT)));
                return new Result(promise);
            } catch (Throwable error) {
                asked.exchange.rule = null;
                throw error;
            }
        }
    };

    /** `onSuccess(channel, address)`: there is a connection, and now the client may begin with TLS. */
    private static final Hook CONNECTED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Asked asked = BY_FUTURE.get(Its.get(self, "future"));
            if (asked == null || !asked.isDiverted()) return null;
            IS_DIVERTED.set(true);
            return asked;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            if (state != null) IS_DIVERTED.remove();
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state != null) IS_DIVERTED.remove();
        }
    };

    /** The collector knows no TLS, and no HTTP/2. */
    private static final Hook IS_SECURE = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            return IS_DIVERTED.get() == null ? null : new Result(false);
        }
    };

    /** `setKeepAlive(isKept)`, as the answer says it: the next request is not one for the collector. */
    private static final Hook KEPT = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Netty.Asked asked = BY_FUTURE.get(self);
            if (asked != null && asked.isDiverted()) args[0] = false;
            return null;
        }
    };

    /** `writeRequest(future, channel)` */
    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Asked asked = BY_FUTURE.get(args[0]);
            boolean isHttp2 = Netty.isHttp2(args[1]);
            // To a proxy, which is to open a way to the server first.
            boolean isTunnel = Its.call(Its.call(Its.call(args[0], "getNettyRequest"), "getHttpRequest"), "method").toString().equals("CONNECT");
            if (asked == null || asked.exchange == null || isTunnel) {
                if (!isHttp2) Netty.expect(args[1], null);
                return null;
            }
            Netty.Exchange exchange = asked.exchange;
            if (exchange.isLate) {
                Netty.Later later = new Netty.Later(self, "writeRequest", args);
                Object loop = Its.call(args[1], "eventLoop");
                // Its own timeouts go on.
                Its.call(self, "scheduleReadTimeout", args[0]);
                exchange.isLate = false;
                exchange.wasHeld = true;
                later.in(loop, exchange.rule.delay);
                return NOTHING;
            }
            // The app may not want it anymore.
            if (exchange.wasHeld && (Boolean) Its.call(args[0], "isDone")) return NOTHING;
            asked.isSent = true;
            if (!isHttp2) Netty.expect(args[1], exchange);
            return null;
        }
    };

    /** `sendHttp2Frames(future, channel)`, with a channel that is only for this request */
    private static final Hook SENT_AS_HTTP2 = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Asked asked = BY_FUTURE.get(args[0]);
            if (asked != null && asked.exchange != null) Http2.expect(args[1], asked.exchange);
            return null;
        }
    };

    private static Object enter(Object future) {
        Netty.Asked asked = BY_FUTURE.get(future);
        return asked == null ? null : Context.during(asked.parent);
    }

    private static void fail(Object future, Throwable error) throws Exception {
        Netty.Asked asked = BY_FUTURE.get(future);
        if (asked != null && asked.exchange != null && !asked.exchange.call.isOver() && !(Boolean) Its.call(future, "isDone")) asked.exchange.call.fail(error);
    }

    /** `abort(channel, future, error)`: version 2 closes the channel, and only then says why. */
    private static final Hook ABORTED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            fail(args[1], (Throwable) args[2]);
            return null;
        }
    };

    /** `abort(error)` */
    private static final Hook FAILED = new Netty.Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            fail(self, (Throwable) args[0]);
            return enter(self);
        }
    };

    /** `cancel(byForce)` */
    private static final Hook CANCELLED = new Netty.Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Netty.Asked asked = BY_FUTURE.get(self);
            if (asked != null && asked.exchange != null && !(Boolean) Its.call(self, "isDone")) asked.exchange.drop();
            return enter(self);
        }
    };
}
