package netbridge;

import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Queue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.BiFunction;

/**
 * Netty, which most reactive clients and servers are built on. All that they send and get goes through its codecs for
 * HTTP, where the agent has it as it is on the wire. The requests of a server are known from that alone. Which call of the
 * app a request belongs to only the client can say, see ReactorNetty and Vertx.
 */
final class Netty {
    private static final BiFunction<Object, Throwable, Throwable> ERROR = new BiFunction<Object, Throwable, Throwable>() {
        @Override
        public Throwable apply(Object result, Throwable error) {
            return error;
        }
    };

    /** A call of the app that a client makes on a channel. */
    static class Exchange {
        /** Null if it is none that is to be shown. */
        final Call call;
        final Call parent;
        /** Where the collector answers it, or null. The client is connected to that, and has no idea. It's null too if that could not be done. */
        Rule rule;
        /** Whether a rule holds this call back, and that is still to come. */
        boolean isLate;
        /** Whether that has been done. */
        boolean wasHeld;
        /** Set as soon as the answer has begun, and not just something in between, as 100 Continue. */
        private boolean isAnswered;
        /** What it was begun with, by `begin`. */
        private String method, url;
        /** What the client is to do once the collector has answered, or null. */
        Later whenDone;
        /** Where the client tells the app how the call has ended, if it does that so. */
        CompletableFuture<?> end;

        Exchange(Call call, Call parent, Rule rule) {
            this.call = call;
            this.parent = parent;
            this.rule = rule;
            isLate = rule != null && !rule.isDiverted() && rule.delay > 0;
        }

        /** The url with this path, if the app has asked for another one at first. */
        String movedTo(String path) {
            return null;
        }

        /** The app doesn't want the rest of it. */
        void drop() {
            if (call == null) return;
            if (call.isAnswered()) call.end(true, null, null);
            else call.fail("CancellationException: the app has cancelled it", null);
        }

        /** The client has this error for the app. */
        void fail(Throwable error) {
            // The AWS SDK has an exception of its own for a response that the app doesn't want to the end.
            if (error.getClass().getSimpleName().endsWith("CancellationException")) drop();
            else if (call != null) call.fail(error);
        }

        /**
         * The connection is gone. A client would have said so by now if this were an error. One that says it with a
         * CompletableFuture has, but whoever listens to that may hear of it later: any thread that waits for the future
         * can be the one that tells them, as the thread of the app that has asked for the call.
         */
        void closed() {
            Throwable error = end == null ? null : end.handle(ERROR).getNow(null);
            if (error == null) drop();
            else fail(error);
        }

        boolean isDiverted() {
            return rule != null && rule.isDiverted();
        }

    }

    /** One that no client has told of. All there is to know of it is what goes through the channel. */
    private static final class Unknown extends Exchange {
        Unknown(Call call, Call parent, Rule rule) {
            super(call, parent, rule);
        }

        @Override
        void drop() {
            if (call.isAnswered()) super.drop();
            else call.fail("ClosedChannelException: the connection was closed", null);
        }
    }

    /** All that comes of one request of the app: also redirects, and further tries. Each of them is a call. */
    static class Asked {
        final List<Message> stack;
        final Call parent;
        /** The last call. Null if it is none that is to be shown. */
        Exchange exchange;
        boolean isSent;
        /** What the client says if a server closes the connection without an answer. */
        private final String closed;

        Asked(String closed, List<Message> stack, Call parent) {
            this.closed = closed;
            this.stack = stack;
            this.parent = parent;
        }

        Asked(String closed) {
            this(closed, Lines.ofApp(), Context.inbound());
        }

        /** The next one. `actions`: as in Netty.begin(). */
        void begin(String method, String url, Headers headers, String actions) {
            if (exchange != null && !exchange.isAnswered && !exchange.call.isAnswered()) {
                // There was no connection for it, so this is the same one again.
                if (!isSent && !exchange.call.isOver() && exchange.method.equals(method) && exchange.url.equals(url)) return;
                exchange.call.fail(closed, null);
            }
            isSent = false;
            exchange = null;
            exchange = Netty.begin(method, url, headers, stack, parent, actions);
        }

        boolean isDiverted() {
            return exchange != null && exchange.isDiverted();
        }
    }

    /** What is going on in a channel. There is one thread for that. */
    private static final class Line {
        /** What a client still waits for here, the next one first. Most send one request at a time. */
        final ArrayDeque<Exchange> exchanges = new ArrayDeque<Exchange>();
        /** The one whose request has gone out last. */
        Exchange sent;
        /** Requests that a server has got here. It answers them in this order. */
        final ArrayDeque<Call> requests = new ArrayDeque<Call>();
        String scheme;
        /** Whether a client tells of its requests here. Else the agent has to see for itself. */
        boolean isKnown;
        /** The request that the agent has seen on its way to the codec. */
        Object seen;
        /** What is to be written once a rule doesn't hold it back anymore. Null if none does. */
        volatile Queue<Later> held;
    }

    private static final Attached<Line> LINES = new Attached<Line>();
    /** By the message that a request has come in as. */
    private static final Attached<Call> REQUESTS = new Attached<Call>();
    private static final String HTTP = "io/netty/handler/codec/http/", CONTEXT = "(Lio/netty/channel/ChannelHandlerContext;";
    private static final String STREAMS = "io/netty/handler/codec/http2/Http2StreamFrameToHttpObjectCodec";
    /** Whether a handler with this class reads HTTP/1.1. */
    private static final ClassValue<Boolean> IS_HTTP = kindOf("http\\.Http(ClientCodec|ServerCodec|ObjectDecoder)");
    /** Or all of a connection with HTTP/2. */
    private static final ClassValue<Boolean> IS_HTTP2 = kindOf("http2\\.Http2ConnectionHandler");

    private Netty() {
    }

    /** Whether a class is, or extends, one that Netty has for a codec. */
    static ClassValue<Boolean> kindOf(final String names) {
        return new ClassValue<Boolean>() {
            @Override
            protected Boolean computeValue(Class<?> type) {
                for (Class<?> one = type; one != null; one = one.getSuperclass()) {
                    if (one.getName().matches("io\\.netty\\.handler\\.codec\\." + names)) return true;
                }
                return false;
            }
        };
    }

    static void addTo(Weaver weaver) {
        // What the codec of a client is, and the one below for HTTP/2.
        weaver.add("io/netty/channel/CombinedChannelDuplexHandler", "write", "", new Written(false))
            .add("io/netty/handler/codec/MessageToMessageCodec", "write", "", new Written(true));
        weaver.add(HTTP + "HttpObjectEncoder", "encode", CONTEXT + "Ljava/lang/Object;Ljava/util/List;)", new Sent(false))
            .add("io/netty/handler/codec/ByteToMessageDecoder", "fireChannelRead", CONTEXT + "Lio/netty/handler/codec/CodecOutputList;", RECEIVED)
            .add("io/netty/handler/codec/ByteToMessageDecoder", "channelInactive", "", CLOSED)
            // Over HTTP/2 each request has a channel of its own, with this in it.
            .add(STREAMS, "encode", CONTEXT + "Lio/netty/handler/codec/http/HttpObject;", new Sent(true))
            .add(STREAMS, "decode", CONTEXT + "Lio/netty/handler/codec/http2/Http2StreamFrame;", FRAME_RECEIVED)
            .add("io/netty/handler/codec/MessageToMessageCodec", "channelRead", "", FRAME);
        for (String server : new String[] {"socket/nio/Nio", "epoll/Epoll", "kqueue/KQueue", "uring/IoUring"}) weaver.add("io/netty/channel/" + server + "ServerSocketChannel", "doBind", "", LISTENS);
    }

    /** All that a rule can do. */
    static final String ALL = "response fail delay";

    /** A call that the app makes, with the rule there is for it. Null if it is one of ours. `actions`: what a rule can do with this client. */
    static Exchange begin(String method, String url, Headers headers, List<Message> stack, Call parent, String actions) {
        return begin(method, url, headers, stack, parent, actions, true);
    }

    private static Exchange begin(String method, String url, Headers headers, List<Message> stack, Call parent, String actions, boolean isKnown) {
        URI uri = URI.create(url);
        if (Link.isOwn(uri.getHost(), uri.getPort())) return null;
        Rule rule = Rule.of(method, url);
        if (rule != null && !actions.contains(rule.action)) rule = null;
        Message more = new Message().add("stack", stack);
        if (rule != null) more.add("mocked", rule.id).add("mockAction", rule.action);
        Call call = new Call(method, url, headers, parent, more);
        Exchange exchange = isKnown ? new Exchange(call, parent, rule) : new Unknown(call, parent, rule);
        exchange.method = method;
        exchange.url = url;
        return exchange;
    }

    /** A client has a request on its way out of which nobody has told. */
    private static void see(Object channel, Object message, boolean isHttp2, String actions) throws Exception {
        Line line = lineOf(channel);
        String method = Its.call(message, "method").toString(), uri = (String) Its.call(message, "uri");
        // Only a proxy hears of this one. There is another one behind it, or that which the app has sent.
        if (line.isKnown || line.seen == message || method.equals("CONNECT")) return;
        line.seen = message;
        line.sent = null;
        Headers headers = headersIn(Its.call(message, "headers"), isHttp2);
        String host = headers.get("host");
        if (uri.startsWith("/") && host == null) return;
        if (uri.startsWith("/")) uri = (isSecure(isHttp2 ? Its.call(channel, "parent") : channel) ? "https://" : "http://") + host + uri;
        Exchange exchange = begin(method, uri, headers, Lines.ofApp(), Context.inbound(), actions, false);
        // The answer to one that isn't shown is not for the next one.
        line.exchanges.add(exchange == null ? new Exchange(null, null, null) : exchange);
        line.sent = exchange;
        if (exchange != null && exchange.isLate) hold(channel, exchange);
    }

    /** Have all that is written there wait, as the rule wants it. The client goes on as if the server were slow. */
    static void hold(Object channel, Exchange exchange) throws Exception {
        Line line = lineOf(channel);
        Release release = new Release(line);
        Object loop = Its.call(channel, "eventLoop");
        exchange.isLate = false;
        // Before the release can run: a client may call this from a thread of its own, and the time may be short.
        line.held = release.held;
        try {
            ((ScheduledExecutorService) loop).schedule(release, exchange.rule.delay, TimeUnit.MILLISECONDS);
        } catch (Throwable error) {
            line.held = null;
            throw error;
        }
    }

    /** Has what was held back go out. */
    private static final class Release implements Runnable {
        private final Line line;
        final Queue<Later> held = new ConcurrentLinkedQueue<Later>();

        Release(Line line) {
            this.line = line;
        }

        @Override
        public void run() {
            if (line.held == held) line.held = null;
            for (Later one : held) one.run();
        }
    }

    /** A method of a client that a rule has the app wait for. It is looked up at once, so that nothing can go wrong with that later. */
    static final class Later implements Runnable {
        private final Object of;
        private final Method method;
        private final Object[] args;

        Later(Object of, String name, Object... args) throws Exception {
            this.of = of;
            this.args = args;
            method = Its.methodFor(of, name, args);
            Its.open(method);
        }

        /** `loop`: the thread of a channel, or one of those that a client has. */
        void in(Object loop, long milliseconds) {
            ((ScheduledExecutorService) loop).schedule(this, milliseconds, TimeUnit.MILLISECONDS);
        }

        @Override
        public void run() {
            try {
                method.invoke(of, args);
            } catch (Throwable error) {
                Quiet.trouble(error);
            }
        }
    }

    /** What a channel does if the server takes too long. */
    static Later readTimeout(Object channel) throws Exception {
        Object error = Class.forName("io.netty.handler.timeout.ReadTimeoutException", false, channel.getClass().getClassLoader()).getField("INSTANCE").get(null);
        return new Later(Its.call(channel, "pipeline"), "fireExceptionCaught", error);
    }

    /** The next request on this channel is that of a call. Without one the agent has to see for itself. */
    static void expect(Object channel, Exchange exchange) {
        Line line = lineOf(channel);
        line.isKnown = exchange != null;
        line.exchanges.clear();
        if (exchange != null) line.exchanges.add(exchange);
        line.sent = exchange;
    }

    /** The same for a client that may still wait for others there. */
    static void expectNext(Object channel, Exchange exchange) {
        Line line = lineOf(channel);
        line.isKnown = true;
        line.exchanges.add(exchange);
        line.sent = exchange;
    }

    static Exchange exchangeOn(Object channel) {
        Line line = LINES.get(channel);
        return line == null ? null : line.exchanges.peek();
    }

    /** What has begun with HTTP/1.1, and goes on as the first stream of HTTP/2. */
    static Exchange upgraded(Object channel) {
        Line line = LINES.get(channel);
        return line == null ? null : line.exchanges.poll();
    }

    /** The same for a request that a server has got. */
    static Call upgradedRequest(Object channel) {
        Line line = LINES.get(channel);
        return line == null ? null : line.requests.poll();
    }

    /** The connection of a client is of no use anymore. */
    static void fail(Object channel, String error) {
        Line line = LINES.get(channel);
        if (line == null) return;
        for (Exchange exchange : line.exchanges) {
            if (exchange.call != null) exchange.call.fail(error, null);
        }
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

    private static final byte[] NO_BYTES = {};

    interface Side {
        int wanted(long count);

        void add(byte[] data, int count);
    }

    /** The part of a body that is in this message, if there is one. */
    static void tellBody(Object message, Side side) throws Exception {
        if (Its.isA(message, "io.netty.channel.DefaultFileRegion")) {
            tellFile(message, side);
            return;
        }
        Object buffer = Its.isA(message, "io.netty.buffer.ByteBuf") ? message : isA(message, "HttpContent") ? Its.call(message, "content") : null;
        if (buffer == null) return;
        int count = (Integer) Its.call(buffer, "readableBytes");
        if (count == 0) return;
        byte[] data = new byte[side.wanted(count)];
        if (data.length > 0) Its.call(buffer, "getBytes", Its.call(buffer, "readerIndex"), data);
        side.add(data, count);
    }

    /** Part of a file, which the system is to send by itself. */
    private static void tellFile(Object region, Side side) throws Exception {
        int count = (int) Math.min((Long) Its.call(region, "count"), Integer.MAX_VALUE);
        ByteBuffer data = ByteBuffer.allocate(side.wanted(count));
        if (data.hasRemaining()) {
            Its.call(region, "open");
            FileChannel file = (FileChannel) Its.get(region, "file");
            long from = (Long) Its.call(region, "position");
            while (data.hasRemaining() && file.read(data, from + data.position()) > 0) continue;
        }
        side.add(Arrays.copyOf(data.array(), data.position()), count);
    }

    static void tellRequestBody(final Call call, Object message) throws Exception {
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
    }

    static void tellResponseBody(final Call call, Object message) throws Exception {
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
    }

    /** Not if more is to come: the real one, or all of it over HTTP/2. */
    private static boolean isAnswer(int status, Object message) throws Exception {
        return status >= 200 || status == 101 && !"h2c".equalsIgnoreCase(headersIn(Its.call(message, "headers"), false).get("upgrade"));
    }

    /** `encode(ctx, message, out)`: what a client or a server sends, the first part of it with the headers. */
    private static final class Sent extends Hook {
        private final boolean isHttp2;

        Sent(boolean isHttp2) {
            this.isHttp2 = isHttp2;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel"), message = args[1];
            if (isA(message, "HttpRequest")) see(channel, message, isHttp2, "");
            Line line = LINES.get(channel);
            if (line == null) return null;
            // A client may send the same one again.
            line.seen = null;
            if (isA(message, "HttpResponse") || line.sent == null) {
                if (!line.requests.isEmpty()) answered(line, message);
                return null;
            }
            if (line.sent.call == null) return null;
            if (isA(message, "HttpRequest")) line.sent.call.request(headersIn(Its.call(message, "headers"), isHttp2), line.sent.movedTo((String) Its.call(message, "uri")));
            tellRequestBody(line.sent.call, message);
            return line.sent.isDiverted() ? line.sent : null;
        }

        private void answered(Line line, Object message) throws Exception {
            Call call = line.requests.peek();
            if (isA(message, "HttpResponse")) {
                int status = (Integer) Its.call(Its.call(message, "status"), "code");
                if (!isAnswer(status, message)) return;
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
            byte[] ours = isA(args[1], "HttpRequest") ? ((Exchange) state).rule.request(Its.call(args[1], "method").toString()) : NO_BYTES;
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

    /** `write(ctx, message, promise)` of a codec, which has it encoded */
    private static final class Written extends Hook {
        private final boolean isHttp2;

        Written(boolean isHttp2) {
            this.isHttp2 = isHttp2;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            if (!(isHttp2 ? self.getClass().getName().equals(STREAMS.replace('/', '.')) : IS_HTTP.get(self.getClass()))) return null;
            Object channel = Its.call(args[0], "channel");
            Line line = LINES.get(channel);
            // The next request on this connection has its turn after the one that waits.
            if ((line == null || line.held == null) && isA(args[1], "HttpRequest")) {
                see(channel, args[1], isHttp2, "delay");
                line = LINES.get(channel);
            }
            Queue<Later> held = line == null ? null : line.held;
            if (held == null) return null;
            Later message = new Later(self, "write", args), flush = new Later(args[0], "flush");
            held.add(message);
            held.add(flush);
            return NOTHING;
        }
    }

    /** `write(ctx, message, promise)` of what makes frames of HTTP/2 from messages of HTTP/1.1 */
    static final Hook SENT_AS_HTTP2 = new Hook() {
        private final Sent sent = new Sent(true);

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            sent.before(self, args);
            return null;
        }
    };

    /** What a client or a server has got. */
    static void received(Object channel, Object message, boolean isHttp2) throws Exception {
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
        if (exchange == null || !isA(message, "HttpObject")) return;
        if (isA(message, "HttpResponse")) exchange.isAnswered = isAnswer((Integer) Its.call(Its.call(message, "status"), "code"), message);
        if (exchange.call != null && !exchange.call.isOver()) tellAnswer(exchange, message, isHttp2);
        // Of whatever comes next it's not the answer.
        if (exchange.isAnswered && isA(message, "LastHttpContent")) LINES.get(channel).exchanges.poll();
    }

    private static void tellAnswer(Exchange exchange, Object message, boolean isHttp2) throws Exception {
        Call call = exchange.call;
        Object result = Its.call(message, "decoderResult");
        if ((Boolean) Its.call(result, "isFailure")) {
            call.fail((Throwable) Its.call(result, "cause"));
            return;
        }
        if (!exchange.isAnswered) return;
        if (isA(message, "HttpResponse")) {
            Object status = Its.call(message, "status"), headers = Its.call(message, "headers");
            // That is between the collector and us.
            if (exchange.isDiverted()) Its.call(headers, "remove", "connection");
            if (exchange.isDiverted() && exchange.whenDone != null) exchange.whenDone.run();
            call.response((Integer) Its.call(status, "code"), (String) Its.call(status, "reasonPhrase"), headersIn(headers, isHttp2), isHttp2);
        }
        tellResponseBody(call, message);
        if (!isA(message, "LastHttpContent")) return;
        List<String[]> trailers = headersIn(Its.call(message, "trailingHeaders"), isHttp2).list;
        call.end(false, trailers.isEmpty() ? null : trailers, null);
    }

    static InetSocketAddress addressOf(Object channel) throws Exception {
        Object address = Its.call(channel, "localAddress");
        return address instanceof InetSocketAddress ? (InetSocketAddress) address : null;
    }

    /** Whether all of a connection is HTTP/2, with a channel of its own for each request. */
    static boolean isHttp2(Object channel) throws Exception {
        for (Object handler : handlersOf(channel)) {
            if (IS_HTTP2.get(handler.getClass())) return true;
        }
        return false;
    }

    private static Collection<?> handlersOf(Object channel) throws Exception {
        return ((Map<?, ?>) Its.call(Its.call(channel, "pipeline"), "toMap")).values();
    }

    private static boolean isSecure(Object channel) throws Exception {
        for (Object handler : handlersOf(channel)) {
            if (Its.isA(handler, "io.netty.handler.ssl.SslHandler")) return true;
        }
        return false;
    }

    /** What the app does as it gets something for this call, or else from this channel, it does for that request. */
    private static Object enter(Object channel, Exchange exchange) {
        if (exchange != null) return Context.during(exchange.parent);
        Line line = LINES.get(channel);
        return line == null || line.requests.isEmpty() ? null : Context.during(line.requests.peekLast());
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
            Exchange exchange = exchangeOn(channel);
            for (int i = 0; i < (Integer) args[2]; i++) received(channel, ((List<?>) args[1]).get(i), false);
            return enter(channel, exchange);
        }
    };

    /** `channelInactive(ctx)` */
    private static final Hook CLOSED = new Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            return IS_HTTP.get(Its.call(args[0], "handler").getClass()) ? enter(channel, exchangeOn(channel)) : null;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            super.after(state, self, args, result);
            Class<?> handler = Its.call(args[0], "handler").getClass();
            if (!IS_HTTP.get(handler) && !IS_HTTP2.get(handler)) return result;
            Object channel = Its.call(args[0], "channel");
            Http2.closed(channel);
            Line line = LINES.remove(channel);
            if (line == null) return result;
            for (Exchange exchange : line.exchanges) exchange.closed();
            for (Call call : line.requests) call.end(true, null, null);
            return result;
        }
    };

    /** `decode(ctx, frame, out)` */
    private static final Hook FRAME_RECEIVED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            Exchange exchange = exchangeOn(channel);
            for (Object message : (List<?>) args[2]) received(channel, message, true);
            // Until the end of the next one, which has called this.
            enter(channel, exchange);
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

    /** Something that gets `(ctx, …)`, and passes that on to the app. */
    static final Hook PASSED_ON = new Passing() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object channel = Its.call(args[0], "channel");
            return enter(channel, exchangeOn(channel));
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
