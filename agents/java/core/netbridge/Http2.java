package netbridge;

import java.net.InetSocketAddress;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * HTTP/2 where one handler of Netty has the whole connection, as in Vert.x. Each request is a stream with a number there.
 * Others have a channel for each of them, which Netty knows of.
 */
final class Http2 {
    /** One request: a call that a client makes, or one that the app's server has got. */
    private static final class Stream {
        /** Null for a server. */
        final Netty.Exchange exchange;
        final Call call;
        /** The headers that have gone out last. */
        Object sent;

        Stream(Netty.Exchange exchange, Call call) {
            this.exchange = exchange;
            this.call = call;
        }

        /** What the app does with what comes in here it does for this request. */
        Object enter() {
            return Context.during(exchange == null ? call : exchange.parent);
        }

        boolean isCall() {
            return exchange != null && call != null;
        }

        /** Nothing more is to come. */
        void close() {
            if (exchange != null) exchange.drop();
            else call.end(true, null, null);
        }
    }

    /** By the channel of a connection, and by the number. */
    private static final Attached<Map<Integer, Stream>> STREAMS = new Attached<Map<Integer, Stream>>();
    /** By the channel that is only for one stream, until that has a number. */
    private static final Attached<Netty.Exchange> EXPECTED = new Attached<Netty.Exchange>();
    private static final String HTTP2 = "io/netty/handler/codec/http2/", CONTEXT = "(Lio/netty/channel/ChannelHandlerContext;I";
    /** One that makes a channel for each stream. */
    private static final ClassValue<Boolean> SPLITS = Netty.kindOf("http2\\.Http2FrameCodec");

    private Http2() {
    }

    static void addTo(Weaver weaver) {
        String reader = HTTP2 + "DefaultHttp2ConnectionDecoder$FrameReadListener", writer = HTTP2 + "DefaultHttp2ConnectionEncoder";
        // The other one with this name calls it.
        weaver.add(reader, "onHeadersRead", "ISZIZ)", GOT_HEADERS)
            .add(reader, "onDataRead", "", GOT_DATA)
            .add(reader, "onRstStreamRead", "", GOT_RESET)
            .add(writer, "writeHeaders", "", SENT_HEADERS)
            .add(writer, "writeData", "", SENT_DATA)
            .add(HTTP2 + "Http2ConnectionHandler", "resetStream", CONTEXT + "J", SENT_RESET)
            .add(HTTP2 + "Http2FrameCodec", "initializeNewStream", "", NUMBERED);
    }

    private static Map<Integer, Stream> streamsOf(Object channel) {
        Map<Integer, Stream> streams = STREAMS.get(channel);
        if (streams == null) STREAMS.put(channel, streams = new ConcurrentHashMap<Integer, Stream>());
        return streams;
    }

    /** The stream with this number is that of a call. */
    static void expect(Object channel, int id, Netty.Exchange exchange) {
        streamsOf(channel).put(id, new Stream(exchange, exchange.call));
    }

    /** The same for a client that sends frames, and doesn't know the numbers. */
    static void expect(Object channel, Netty.Exchange exchange) {
        EXPECTED.put(channel, exchange);
    }

    private static Stream streamOn(Object channel, int id) {
        Map<Integer, Stream> streams = STREAMS.get(channel);
        return streams == null ? null : streams.get(id);
    }

    private static void remove(Object channel, int id) {
        Map<Integer, Stream> streams = STREAMS.get(channel);
        if (streams != null) streams.remove(id);
    }

    /** The connection of a client is of no use anymore. */
    static void fail(Object channel, String error) {
        Map<Integer, Stream> streams = STREAMS.get(channel);
        if (streams == null) return;
        for (Integer id : streams.keySet()) fail(channel, id, error);
    }

    static void fail(Object channel, int id, String error) {
        Stream stream = streamOn(channel, id);
        if (stream != null && stream.isCall()) stream.call.fail(error, null);
    }

    static void closed(Object channel) {
        Map<Integer, Stream> streams = STREAMS.remove(channel);
        if (streams == null) return;
        for (Stream stream : streams.values()) stream.close();
    }

    private static String textOf(Object headers, String name) throws Exception {
        Object text = Its.call(headers, name);
        return text == null ? null : text.toString();
    }

    /** Zero if they are not those that an answer begins with. */
    private static int statusIn(Object headers) throws Exception {
        String status = textOf(headers, "status");
        return status == null ? 0 : Integer.parseInt(status);
    }

    private static Headers headersIn(Object headers) throws Exception {
        Headers all = new Headers();
        String host = textOf(headers, "authority");
        if (host != null) all.add("host", host);
        for (Object header : (Iterable<?>) headers) {
            Map.Entry<?, ?> entry = (Map.Entry<?, ?>) header;
            if (!entry.getKey().toString().startsWith(":")) all.add(entry.getKey().toString(), entry.getValue());
        }
        return all;
    }

    /** A server has got a request, unless there is a channel for it that tells of it, or gRPC does. */
    private static Stream begin(Object context, Object channel, Object headers) throws Exception {
        Class<?> handler = Its.call(context, "handler").getClass();
        if (SPLITS.get(handler) || handler.getName().startsWith("io.grpc.")) return null;
        String method = textOf(headers, "method"), host = textOf(headers, "authority"), path = textOf(headers, "path"), scheme = textOf(headers, "scheme");
        // A response has none of these, and a tunnel through a proxy only the first one.
        if (method == null || path == null || scheme == null) return null;
        InetSocketAddress here = Netty.addressOf(channel);
        if (here != null) Servers.listens(here.getPort());
        Headers all = headersIn(headers);
        if (host == null) host = all.get("host");
        if (host == null) host = "localhost" + (here == null ? "" : ":" + here.getPort());
        return new Stream(null, Servers.begin(method, scheme + "://" + host + path, all, true));
    }

    /** `onHeadersRead(ctx, id, headers, …, isLast)`: those that a message begins with, or that come after its body. */
    private static final Hook GOT_HEADERS = new Netty.Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel"), headers = args[2];
            int id = (Integer) args[1];
            Stream stream = streamOn(channel, id);
            if (stream == null) {
                stream = begin(args[0], channel, headers);
                // It has asked for HTTP/2 with HTTP/1.1, and this is the answer to that request.
                Netty.Exchange exchange = stream == null && id == 1 && !SPLITS.get(Its.call(args[0], "handler").getClass()) ? Netty.upgraded(channel) : null;
                if (exchange != null) stream = new Stream(exchange, exchange.call);
                if (stream == null) return null;
                streamsOf(channel).put(id, stream);
            }
            if (stream.exchange == null) return stream.enter();
            int status = statusIn(headers);
            boolean isLast = (Boolean) args[args.length - 1];
            if (stream.call != null && !stream.call.isOver() && (status == 0 || status >= 200)) {
                if (status > 0) stream.call.response(status, "", headersIn(headers), true);
                List<String[]> trailers = status > 0 ? null : headersIn(headers).list;
                if (isLast) stream.call.end(false, trailers, null);
            }
            if (isLast) remove(channel, id);
            return stream.enter();
        }
    };

    /** `onDataRead(ctx, id, data, padding, isLast)` */
    private static final Hook GOT_DATA = new Netty.Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            Stream stream = streamOn(channel, (Integer) args[1]);
            if (stream == null) return null;
            if (stream.exchange == null) return stream.enter();
            boolean isLast = (Boolean) args[4];
            if (stream.call != null && !stream.call.isOver()) {
                Netty.tellResponseBody(stream.call, args[2]);
                if (isLast) stream.call.end();
            }
            if (isLast) remove(channel, (Integer) args[1]);
            return stream.enter();
        }
    };

    /** `onRstStreamRead(ctx, id, code)` */
    private static final Hook GOT_RESET = new Netty.Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            Stream stream = streamOn(channel, (Integer) args[1]);
            if (stream == null) return null;
            if (stream.isCall()) stream.call.fail("StreamResetException: Stream reset: " + args[2], null);
            stream.close();
            remove(channel, (Integer) args[1]);
            return stream.enter();
        }
    };

    /** `writeHeaders(ctx, id, headers, …, isLast, promise)`, of which there are two. In old versions one calls the other. */
    private static final Hook SENT_HEADERS = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel"), headers = args[2];
            int id = (Integer) args[1];
            Stream stream = streamOn(channel, id);
            if (stream == null && id == 1) {
                Call request = Netty.upgradedRequest(channel);
                if (request != null) streamsOf(channel).put(id, stream = new Stream(null, request));
            }
            if (stream == null || stream.sent == headers) return null;
            boolean isFirst = stream.sent == null;
            stream.sent = headers;
            if (stream.exchange != null) {
                if (isFirst && stream.call != null) stream.call.request(headersIn(headers), stream.exchange.movedTo(textOf(headers, "path")));
                return null;
            }
            int status = statusIn(headers);
            if (status >= 200) stream.call.response(status, "", headersIn(headers), true);
            answered(stream, channel, id, (Boolean) args[args.length - 2]);
            return null;
        }
    };

    /** `writeData(ctx, id, data, padding, isLast, promise)` */
    private static final Hook SENT_DATA = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            Stream stream = streamOn(channel, (Integer) args[1]);
            if (stream == null) return null;
            if (stream.isCall()) Netty.tellRequestBody(stream.call, args[2]);
            if (stream.exchange == null) answered(stream, channel, (Integer) args[1], (Boolean) args[4]);
            return null;
        }
    };

    private static void answered(Stream stream, Object channel, int id, boolean isLast) {
        if (!isLast) return;
        stream.call.end();
        remove(channel, id);
    }

    /** `resetStream(ctx, id, code, promise)`: this side has enough of it. */
    private static final Hook SENT_RESET = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            Stream stream = streamOn(channel, (Integer) args[1]);
            if (stream == null) return null;
            stream.close();
            remove(channel, (Integer) args[1]);
            return null;
        }
    };

    /** `initializeNewStream(ctx, stream, promise)`, before the first headers go out */
    private static final Hook NUMBERED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object isThere) throws Throwable {
            Object channel = Its.get(args[1], "attachment");
            Netty.Exchange exchange = channel == null ? null : EXPECTED.remove(channel);
            if (exchange != null && (Boolean) isThere) expect(Its.call(args[0], "channel"), (Integer) Its.call(args[1], "id"), exchange);
            return isThere;
        }
    };
}
