package shop;

import static shop.Cases.url;

import io.netty.bootstrap.Bootstrap;
import io.netty.buffer.ByteBuf;
import io.netty.buffer.Unpooled;
import io.netty.channel.Channel;
import io.netty.channel.ChannelHandler;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.ChannelInboundHandlerAdapter;
import io.netty.channel.ChannelInitializer;
import io.netty.channel.SimpleChannelInboundHandler;
import io.netty.channel.nio.NioEventLoopGroup;
import io.netty.channel.socket.nio.NioSocketChannel;
import io.netty.handler.codec.http.DefaultFullHttpRequest;
import io.netty.handler.codec.http.DefaultHttpContent;
import io.netty.handler.codec.http.DefaultHttpRequest;
import io.netty.handler.codec.http.DefaultLastHttpContent;
import io.netty.handler.codec.http.FullHttpRequest;
import io.netty.handler.codec.http.FullHttpResponse;
import io.netty.handler.codec.http.HttpClientCodec;
import io.netty.handler.codec.http.HttpContent;
import io.netty.handler.codec.http.HttpHeaderNames;
import io.netty.handler.codec.http.HttpMethod;
import io.netty.handler.codec.http.HttpObject;
import io.netty.handler.codec.http.HttpObjectAggregator;
import io.netty.handler.codec.http.HttpRequest;
import io.netty.handler.codec.http.HttpUtil;
import io.netty.handler.codec.http.HttpVersion;
import io.netty.handler.codec.http2.Http2FrameCodecBuilder;
import io.netty.handler.codec.http2.Http2MultiplexHandler;
import io.netty.handler.codec.http2.Http2StreamChannelBootstrap;
import io.netty.handler.codec.http2.Http2StreamFrameToHttpObjectCodec;
import io.netty.handler.ssl.ApplicationProtocolConfig;
import io.netty.handler.ssl.SslContext;
import io.netty.handler.ssl.SslContextBuilder;
import io.netty.handler.ssl.util.InsecureTrustManagerFactory;
import java.net.URI;
import java.nio.channels.ClosedChannelException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/** A client that somebody has made with Netty, of which netbridge knows nothing. */
@SuppressWarnings("deprecation")
final class NettyClients {
    private static final NioEventLoopGroup LOOPS = new NioEventLoopGroup(1, task -> {
        Thread thread = new Thread(task, "netty");
        thread.setDaemon(true);
        return thread;
    });

    private NettyClients() {
    }

    /** What comes back, one after another. */
    private static final class Answers extends SimpleChannelInboundHandler<HttpObject> {
        final BlockingQueue<Object> all = new LinkedBlockingQueue<>();

        @Override
        protected void channelRead0(ChannelHandlerContext context, HttpObject message) {
            if (message instanceof FullHttpResponse) {
                FullHttpResponse response = (FullHttpResponse) message;
                all.add(new Object[] {response.status().code(), response.headers().get("content-type"), response.content().toString(StandardCharsets.UTF_8)});
            } else if (message instanceof HttpContent && ((HttpContent) message).content().isReadable()) {
                all.add("some");
            }
        }

        @Override
        public void channelInactive(ChannelHandlerContext context) {
            all.add(new ClosedChannelException());
        }

        @Override
        public void exceptionCaught(ChannelHandlerContext context, Throwable error) {
            all.add(error);
            context.close();
        }

        Object next() throws Exception {
            Object one = all.poll(20, TimeUnit.SECONDS);
            if (one instanceof Exception) throw (Exception) one;
            return one;
        }
    }

    private static Channel connect(URI to, SslContext tls, ChannelHandler... handlers) throws Exception {
        return new Bootstrap().group(LOOPS).channel(NioSocketChannel.class).handler(new ChannelInitializer<Channel>() {
            @Override
            protected void initChannel(Channel channel) {
                if (tls != null) channel.pipeline().addLast(tls.newHandler(channel.alloc(), to.getHost(), to.getPort()));
                channel.pipeline().addLast(handlers);
            }
        }).connect(to.getHost(), to.getPort()).sync().channel();
    }

    private static FullHttpRequest request(HttpMethod method, String url, String body) {
        URI uri = URI.create(url);
        FullHttpRequest request = new DefaultFullHttpRequest(HttpVersion.HTTP_1_1, method, uri.getRawPath() + "?" + uri.getRawQuery(), Unpooled.copiedBuffer(body, StandardCharsets.UTF_8));
        request.headers().set(HttpHeaderNames.HOST, uri.getHost() + ":" + uri.getPort());
        if (!body.isEmpty()) HttpUtil.setContentLength(request, request.content().readableBytes());
        return request;
    }

    /** All of them at once over one connection. */
    private static List<Object> seen(SslContext tls, FullHttpRequest... requests) throws Exception {
        Answers answers = new Answers();
        Channel channel = connect(URI.create((tls == null ? "http://" : "https://") + requests[0].headers().get(HttpHeaderNames.HOST)), tls, new HttpClientCodec(), new HttpObjectAggregator(1 << 20), answers);
        List<Object> seen = new ArrayList<>();
        try {
            for (FullHttpRequest request : requests) channel.writeAndFlush(request);
            for (int i = 0; i < requests.length; i++) seen.add(answers.next());
        } finally {
            channel.close().sync();
        }
        return seen;
    }

    static Object nettyGet() throws Exception {
        FullHttpRequest request = request(HttpMethod.GET, url("/json"), "");
        request.headers().set("X-Of", "the app");
        return seen(null, request);
    }

    static Object nettyPost() throws Exception {
        return seen(null, request(HttpMethod.POST, url("/echo"), "one ü"));
    }

    /** It is the same object each time. */
    static Object nettyAgain() throws Exception {
        FullHttpRequest request = request(HttpMethod.POST, url("/echo"), "again");
        Answers answers = new Answers();
        Channel channel = connect(URI.create(Cases.ORIGIN), null, new HttpClientCodec(), new HttpObjectAggregator(1 << 20), answers);
        List<Object> seen = new ArrayList<>();
        for (int i = 0; i < 3; i++) {
            request.content().readerIndex(0);
            channel.writeAndFlush(request.retain());
            seen.add(answers.next());
        }
        channel.close().sync();
        return seen;
    }

    static Object nettyPipelined() throws Exception {
        return seen(null, request(HttpMethod.GET, url("/slow-ish"), ""), request(HttpMethod.GET, url("/json"), ""), request(HttpMethod.POST, url("/echo"), "three"));
    }

    static Object nettyUpload() throws Exception {
        URI uri = URI.create(url("/echo"));
        Answers answers = new Answers();
        Channel channel = connect(uri, null, new HttpClientCodec(), new HttpObjectAggregator(1 << 20), answers);
        HttpRequest request = new DefaultHttpRequest(HttpVersion.HTTP_1_1, HttpMethod.PUT, uri.getRawPath() + "?" + uri.getRawQuery());
        request.headers().set(HttpHeaderNames.HOST, uri.getAuthority());
        HttpUtil.setTransferEncodingChunked(request, true);
        channel.write(request);
        channel.write(new DefaultHttpContent(bytes("one ")));
        channel.writeAndFlush(new DefaultLastHttpContent(bytes("two")));
        try {
            return answers.next();
        } finally {
            channel.close().sync();
        }
    }

    private static ByteBuf bytes(String text) {
        return Unpooled.copiedBuffer(text, StandardCharsets.UTF_8);
    }

    static Object nettyClosedByTheServer() throws Exception {
        return seen(null, request(HttpMethod.GET, url("/boom"), ""));
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object nettyGivenUp() throws Exception {
        FullHttpRequest request = request(HttpMethod.GET, url("/slow?times=600"), "");
        Answers answers = new Answers();
        Channel channel = connect(URI.create(Cases.ORIGIN), null, new HttpClientCodec(), answers);
        channel.writeAndFlush(request);
        try {
            return answers.next();
        } finally {
            channel.close().sync();
        }
    }

    private static SslContextBuilder trusting() {
        return SslContextBuilder.forClient().trustManager(InsecureTrustManagerFactory.INSTANCE);
    }

    static Object nettySecure() throws Exception {
        FullHttpRequest request = request(HttpMethod.POST, Secure.url("/Echo?case=nettySecure"), "hello");
        request.headers().set("X-Case", "nettySecure");
        return seen(trusting().build(), request);
    }

    static Object nettyHttp2() throws Exception {
        URI uri = URI.create(Secure.url("/Echo?case=nettyHttp2"));
        SslContext tls = trusting().applicationProtocolConfig(new ApplicationProtocolConfig(ApplicationProtocolConfig.Protocol.ALPN, ApplicationProtocolConfig.SelectorFailureBehavior.NO_ADVERTISE, ApplicationProtocolConfig.SelectedListenerFailureBehavior.ACCEPT, "h2")).build();
        Channel connection = connect(uri, tls, Http2FrameCodecBuilder.forClient().build(), new Http2MultiplexHandler(new ChannelInboundHandlerAdapter()));
        Answers answers = new Answers();
        Channel stream = new Http2StreamChannelBootstrap(connection).handler(new ChannelInitializer<Channel>() {
            @Override
            protected void initChannel(Channel channel) {
                channel.pipeline().addLast(new Http2StreamFrameToHttpObjectCodec(false), new HttpObjectAggregator(1 << 20), answers);
            }
        }).open().sync().getNow();
        FullHttpRequest request = request(HttpMethod.POST, uri.toString(), "hello");
        request.headers().set("X-Case", "nettyHttp2");
        stream.writeAndFlush(request);
        try {
            return answers.next();
        } finally {
            connection.close().sync();
        }
    }
}
