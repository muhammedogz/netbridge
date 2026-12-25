package netbridge;

import java.net.InetSocketAddress;
import java.util.ArrayDeque;
import java.util.List;
import java.util.Map;

/**
 * Netty, which most reactive clients and servers are built on. All that they send and get goes through its codecs for
 * HTTP, where the agent has it as it is on the wire. The requests of a server are known from that alone. Which call of the
 * app a request belongs to only the client can say, see ReactorNetty.
 */
final class Netty {
    /** A call of the app that a client makes on a channel. */
    static final class Exchange {
        final Call call, parent;
        /** Where the collector answers it, or null. The client is connected to that, and has no idea. */
        final Rule rule;

        Exchange(Call call, Call parent, Rule rule) {
            this.call = call;
            this.parent = parent;
            this.rule = rule;
        }

        /** The app doesn't want the rest of it. */
        void drop() {
            if (call.isAnswered()) call.end(true, null, null);
            else call.fail("CancellationException: the app has cancelled it", null);
        }

        boolean isDiverted() {
            return rule != null && rule.isDiverted();
        }
    }

    /** What is going on in a channel. There is one thread for that. */
    private static final class Line {
        Exchange exchange;
        /** Requests that a server has got here. It answers them in this order. */
        final ArrayDeque<Call> requests = new ArrayDeque<Call>();
        String scheme;
    }

    private static final Attached<Line> LINES = new Attached<Line>();
    /** By the message that a request has come in as. */
    private static final Attached<Call> REQUESTS = new Attached<Call>();
    private static final String HTTP = "io/netty/handler/codec/http/", CONTEXT = "(Lio/netty/channel/ChannelHandlerContext;";
    private static final String STREAMS = "io/netty/handler/codec/http2/Http2StreamFrameToHttpObjectCodec";
    /** Whether a handler with this class reads HTTP/1.1. */
    private static final ClassValue<Boolean> IS_HTTP = new ClassValue<Boolean>() {
        @Override
        protected Boolean computeValue(Class<?> type) {
            for (Class<?> one = type; one != null; one = one.getSuperclass()) {
                if (one.getName().matches("io\\.netty\\.handler\\.codec\\.http\\.Http(ClientCodec|ServerCodec|ObjectDecoder)")) return true;
            }
            return false;
        }
    };

    private Netty() {
    }

    static void addTo(Weaver weaver) {
        weaver.add(HTTP + "HttpObjectEncoder", "encode", CONTEXT + "Ljava/lang/Object;Ljava/util/List;)", new Sent(false))
            .add("io/netty/handler/codec/ByteToMessageDecoder", "fireChannelRead", CONTEXT + "Lio/netty/handler/codec/CodecOutputList;", RECEIVED)
            .add("io/netty/handler/codec/ByteToMessageDecoder", "channelInactive", "", CLOSED)
            // Over HTTP/2 each request has a channel of its own, with this in it.
            .add(STREAMS, "encode", CONTEXT + "Lio/netty/handler/codec/http/HttpObject;", new Sent(true))
            .add(STREAMS, "decode", CONTEXT + "Lio/netty/handler/codec/http2/Http2StreamFrame;", FRAME_RECEIVED)
            .add("io/netty/handler/codec/MessageToMessageCodec", "channelRead", "", FRAME);
        for (String server : new String[] {"socket/nio/Nio", "epoll/Epoll", "kqueue/KQueue", "uring/IoUring"}) weaver.add("io/netty/channel/" + server + "ServerSocketChannel", "doBind", "", LISTENS);
    }

    /** The next request on this channel is that of a call, or of none that is to be shown. */
    static void expect(Object channel, Exchange exchange) {
        lineOf(channel).exchange = exchange;
    }

    static Exchange exchangeOn(Object channel) {
        Line line = LINES.get(channel);
        return line == null ? null : line.exchange;
    }

    /** The request that has come in as this message, for the first one to ask. */
    static Call requestIn(Object message) {
        return REQUESTS.remove(message);
    }

    private static Line lineOf(Object channel) {
        Line line = LINES.get(channel);
        if (line == null) LINES.put(channel, line = new Line());
        return line;
    }

    private static boolean isA(Object message, String type) {
        return Its.isA(message, "io.netty.handler.codec.http." + type);
    }

    static Headers headersIn(Object headers, boolean isHttp2) throws Exception {
        Headers all = new Headers();
        for (Object header : (List<?>) Its.call(headers, "entries")) {
            Map.Entry<?, ?> entry = (Map.Entry<?, ?>) header;
            String name = entry.getKey().toString();
            // What Netty adds, so that a message of HTTP/2 looks like one of HTTP/1.1.
            if (isHttp2 && (name.startsWith("x-http2-") || name.equalsIgnoreCase("transfer-encoding"))) continue;
            all.add(name, entry.getValue());
        }
        return all;
    }

    private static final byte[] NOTHING = {};

    private interface Side {
        int wanted(long count);

        void add(byte[] data, int count);
    }

    /** The part of a body that is in this message, if there is one. */
    private static void tellBody(Object message, Side side) throws Exception {
        Object buffer = Its.isA(message, "io.netty.buffer.ByteBuf") ? message : isA(message, "HttpContent") ? Its.call(message, "content") : null;
        if (buffer == null) return;
        int count = (Integer) Its.call(buffer, "readableBytes");
        if (count == 0) return;
        byte[] data = new byte[side.wanted(count)];
        if (data.length > 0) Its.call(buffer, "getBytes", Its.call(buffer, "readerIndex"), data);
        side.add(data, count);
    }

    /** `encode(ctx, message, out)`: what a client or a server sends, the first part of it with the headers. */
    private static final class Sent extends Hook {
        private final boolean isHttp2;

        Sent(boolean isHttp2) {
            this.isHttp2 = isHttp2;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Line line = LINES.get(Its.call(args[0], "channel"));
            if (line == null) return null;
            Object message = args[1];
            if (isA(message, "HttpResponse") || line.exchange == null) {
                if (!line.requests.isEmpty()) answered(line, message);
                return null;
            }
            final Call call = line.exchange.call;
            if (isA(message, "HttpRequest")) call.request(headersIn(Its.call(message, "headers"), isHttp2));
            tellBody(message, new Side() {
                @Override
                public int wanted(long count) {
                    return call.wantedOfRequest(count);
                }

                @Override
                public void add(byte[] data, int count) {
                    call.requestBody(data, 0, count, null);
                }
            });
            return line.exchange.isDiverted() ? line.exchange : null;
        }

        private void answered(Line line, Object message) throws Exception {
            Call call = line.requests.peek();
            if (isA(message, "HttpResponse")) {
                int status = (Integer) Its.call(Its.call(message, "status"), "code");
                if (status < 200 && status != 101) return;
                call.response(status, "", headersIn(Its.call(message, "headers"), isHttp2), isHttp2);
            }
            if (!isA(message, "LastHttpContent")) return;
            call.end();
            line.requests.poll();
        }

        /** The request for the real backend is there in bytes. The collector gets one of ours in its place. */
        @Override
        @SuppressWarnings("unchecked")
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            if (state == null) return result;
            byte[] ours = isA(args[1], "HttpRequest") ? ((Exchange) state).rule.request(Its.call(args[1], "method").toString()) : NOTHING;
            List<Object> out = (List<Object>) args[2];
            Object buffer = Class.forName("io.netty.buffer.Unpooled", false, self.getClass().getClassLoader()).getMethod("wrappedBuffer", byte[].class).invoke(null, (Object) ours);
            for (Object one : out) {
                if (Its.isA(one, "io.netty.util.ReferenceCounted")) Its.call(one, "release");
            }
            out.clear();
            out.add(buffer);
            return result;
        }
    }

    /** What a client or a server has got. */
    private static void received(Object channel, Object message, boolean isHttp2) throws Exception {
        if (isA(message, "HttpRequest")) {
            Line line = lineOf(channel);
            Headers headers = headersIn(Its.call(message, "headers"), isHttp2);
            InetSocketAddress here = addressOf(isHttp2 ? Its.call(channel, "parent") : channel);
            if (here != null) Servers.listens(here.getPort());
            if (line.scheme == null) line.scheme = isSecure(isHttp2 ? Its.call(channel, "parent") : channel) ? "https" : "http";
            String host = headers.get("host"), uri = (String) Its.call(message, "uri");
            if (host == null) host = "localhost" + (here == null ? "" : ":" + here.getPort());
            Call request = Servers.begin(Its.call(message, "method").toString(), uri.startsWith("/") ? line.scheme + "://" + host + uri : uri, headers, isHttp2);
            line.requests.add(request);
            REQUESTS.put(message, request);
            return;
        }
        Exchange exchange = exchangeOn(channel);
        if (exchange == null || exchange.call.isOver() || !isA(message, "HttpObject")) return;
        final Call call = exchange.call;
        Object result = Its.call(message, "decoderResult");
        if ((Boolean) Its.call(result, "isFailure")) {
            call.fail((Throwable) Its.call(result, "cause"));
            return;
        }
        if (isA(message, "HttpResponse")) {
            Object status = Its.call(message, "status"), headers = Its.call(message, "headers");
            int code = (Integer) Its.call(status, "code");
            if (code < 200 && code != 101) return;
            // That is between the collector and us.
            if (exchange.isDiverted()) Its.call(headers, "remove", "connection");
            call.response(code, (String) Its.call(status, "reasonPhrase"), headersIn(headers, isHttp2), isHttp2);
        }
        if (!call.isAnswered()) return;
        tellBody(message, new Side() {
            @Override
            public int wanted(long count) {
                return call.wantedOfResponse(count);
            }

            @Override
            public void add(byte[] data, int count) {
                call.responseBody(data, 0, count, null);
            }
        });
        if (!isA(message, "LastHttpContent")) return;
        List<String[]> trailers = headersIn(Its.call(message, "trailingHeaders"), isHttp2).list;
        call.end(false, trailers.isEmpty() ? null : trailers, null);
    }

    private static InetSocketAddress addressOf(Object channel) throws Exception {
        Object address = Its.call(channel, "localAddress");
        return address instanceof InetSocketAddress ? (InetSocketAddress) address : null;
    }

    private static boolean isSecure(Object channel) throws Exception {
        for (Object handler : ((Map<?, ?>) Its.call(Its.call(channel, "pipeline"), "toMap")).values()) {
            if (Its.isA(handler, "io.netty.handler.ssl.SslHandler")) return true;
        }
        return false;
    }

    /** What the app does as it gets something from this channel it does for that request. */
    private static Object enter(Object channel) {
        Line line = LINES.get(channel);
        if (line == null || line.exchange == null && line.requests.isEmpty()) return null;
        return Context.during(line.exchange != null ? line.exchange.parent : line.requests.peekLast());
    }

    /** Around what passes on to the app what has come in. What `before` returns is from Context.during(). */
    abstract static class Passing extends Hook {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Context.goBack(state);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Context.goBack(state);
        }
    }

    /** `fireChannelRead(ctx, messages, count)` */
    private static final Hook RECEIVED = new Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            if (!IS_HTTP.get(Its.call(args[0], "handler").getClass())) return null;
            Object channel = Its.call(args[0], "channel");
            for (int i = 0; i < (Integer) args[2]; i++) received(channel, ((List<?>) args[1]).get(i), false);
            return enter(channel);
        }
    };

    /** `channelInactive(ctx)` */
    private static final Hook CLOSED = new Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            return IS_HTTP.get(Its.call(args[0], "handler").getClass()) ? enter(Its.call(args[0], "channel")) : null;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            super.after(state, self, args, result);
            if (state == null) return result;
            Line line = LINES.remove(Its.call(args[0], "channel"));
            // The client would have said so by now if this were an error.
            if (line.exchange != null) line.exchange.drop();
            for (Call call : line.requests) call.end(true, null, null);
            return result;
        }
    };

    /** `decode(ctx, frame, out)` */
    private static final Hook FRAME_RECEIVED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            for (Object message : (List<?>) args[2]) received(channel, message, true);
            // Until the end of the next one, which has called this.
            enter(channel);
            return result;
        }
    };

    /** `channelRead(ctx, frame)`, which has it decoded and passes that on. */
    private static final Hook FRAME = new Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            return self.getClass().getName().equals(STREAMS.replace('/', '.')) ? Context.during(Context.inbound()) : null;
        }
    };

    /** `doBind(address)` */
    private static final Hook LISTENS = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            InetSocketAddress address = addressOf(self);
            if (address != null) Servers.listens(address.getPort());
            return result;
        }
    };
}
