package shop;

import static shop.Cases.url;

import io.vertx.core.AsyncResult;
import io.vertx.core.Future;
import io.vertx.core.Handler;
import io.vertx.core.Promise;
import io.vertx.core.Vertx;
import io.vertx.core.VertxOptions;
import io.vertx.core.buffer.Buffer;
import io.vertx.core.http.HttpClient;
import io.vertx.core.http.HttpClientOptions;
import io.vertx.core.http.HttpClientRequest;
import io.vertx.core.http.HttpClientResponse;
import io.vertx.core.http.HttpMethod;
import io.vertx.core.http.HttpVersion;
import io.vertx.core.http.PoolOptions;
import io.vertx.core.http.RequestOptions;
import io.vertx.core.http.WebSocketClient;
import io.vertx.core.http.WebSocketConnectOptions;
import io.vertx.core.net.ProxyOptions;
import io.vertx.core.net.ProxyType;
import io.vertx.ext.web.client.HttpResponse;
import io.vertx.ext.web.client.WebClient;
import io.vertx.ext.web.client.WebClientOptions;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

/** The client of Vert.x, and the one for the web that is built on it. */
final class VertxClients {
    /** On a slow machine it would warn of threads that take long, now and then. */
    static final Vertx VERTX = Vertx.vertx(new VertxOptions().setEventLoopPoolSize(2).setWorkerPoolSize(4).setBlockedThreadCheckInterval(600_000));
    static final HttpClient CLIENT = VERTX.createHttpClient();
    private static final WebClient WEB = WebClient.wrap(CLIENT);
    private static final WebSocketClient SOCKETS = VERTX.createWebSocketClient();
    private static final Deque<Object> HELD = new ArrayDeque<>();

    private VertxClients() {
    }

    static <T> T wait(Future<T> future) throws Exception {
        try {
            return future.toCompletionStage().toCompletableFuture().get(20, TimeUnit.SECONDS);
        } catch (ExecutionException error) {
            throw error.getCause() instanceof Exception ? (Exception) error.getCause() : error;
        }
    }

    /** For as long as a case takes. Vert.x 5 closes a client that the garbage collector finds, also in the middle of a call. */
    static synchronized <T> T held(T client) {
        HELD.add(client);
        if (HELD.size() > 20) HELD.remove();
        return client;
    }

    private static HttpClient client(HttpClientOptions options) {
        return held(VERTX.createHttpClient(options));
    }

    static RequestOptions to(String method, String url) {
        return new RequestOptions().setMethod(HttpMethod.valueOf(method)).setAbsoluteURI(url);
    }

    /** To be called where the request is sent. Later than that some of the response may have come in already, and be gone. */
    private static Future<Object> seen(Future<HttpClientResponse> sent) {
        return sent.compose(response -> response.body().map(body -> new Object[] {response.statusCode(), response.statusMessage(), response.getHeader("content-type"), response.getHeader("content-length"), response.version(), body.toString()}));
    }

    private static Object seen(HttpResponse<Buffer> response) {
        return new Object[] {response.statusCode(), response.statusMessage(), response.getHeader("content-type"), response.followedRedirects().size(), response.bodyAsString()};
    }

    private static Future<Object> get(HttpClient client, RequestOptions options) {
        return client.request(options).compose(request -> seen(request.send()));
    }

    static Object vertxGet() throws Exception {
        return wait(get(CLIENT, to("GET", url("/json")).putHeader("X-Of", "the app")));
    }

    static Object vertxPost() throws Exception {
        return wait(CLIENT.request(to("POST", url("/echo"))).compose(request -> seen(request.send("one ü"))));
    }

    /** Nobody knows how long it will be, and it goes out piece by piece. */
    static Object vertxUpload() throws Exception {
        return wait(CLIENT.request(to("PUT", url("/echo"))).compose(request -> {
            request.setChunked(true).putHeader("content-type", "text/plain");
            request.write("one ");
            VERTX.setTimer(5, id -> request.end("two"));
            return seen(request.response());
        }));
    }

    static Object vertxForm() throws Exception {
        return wait(CLIENT.request(to("POST", url("/echo"))).compose(request -> seen(request.putHeader("content-type", "application/x-www-form-urlencoded").send("a=b+c"))));
    }

    /** The app has it decompressed, and netbridge what came over the wire. */
    static Object vertxGzip() throws Exception {
        return wait(get(client(new HttpClientOptions().setDecompressionSupported(true)), to("GET", url("/gzip"))));
    }

    static Object vertxRedirect() throws Exception {
        return wait(get(CLIENT, to("GET", url("/moved")).setFollowRedirects(true)));
    }

    static Object vertxNotFound() throws Exception {
        return wait(get(CLIENT, to("GET", url("/nowhere"))));
    }

    static Object vertxHead() throws Exception {
        return wait(get(CLIENT, to("HEAD", url("/json"))));
    }

    static Object vertxProxied() throws Exception {
        ProxyOptions proxy = new ProxyOptions().setType(ProxyType.HTTP).setHost("127.0.0.1").setPort(Forwarder.port());
        return wait(get(client(new HttpClientOptions().setProxyOptions(proxy)), to("GET", url("/json"))));
    }

    static Object vertxRefused() throws Exception {
        return wait(get(CLIENT, to("GET", Cases.NOBODY + "?case=vertxRefused")));
    }

    static Object vertxClosedByTheServer() throws Exception {
        return wait(get(CLIENT, to("GET", url("/boom"))));
    }

    static Object vertxPassword() throws Exception {
        String url = url("/private");
        return wait(get(CLIENT, to("GET", url)).compose(first -> get(CLIENT, to("GET", url).putHeader("Authorization", "Basic YXBwOnNlY3JldA=="))));
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object vertxGivenUp() throws Exception {
        Promise<Object> some = Promise.promise();
        CLIENT.request(to("GET", url("/slow?times=600"))).onFailure(some::tryFail).onSuccess(request -> request.send().onFailure(some::tryFail).onSuccess(response -> {
            response.exceptionHandler(error -> { });
            response.handler(data -> {
                request.reset();
                some.tryComplete("some");
            });
        }));
        return wait(some.future());
    }

    static Object vertxTooSlow() throws Exception {
        return wait(get(CLIENT, to("GET", Talker.url("/silent?case=vertxTooSlow")).setTimeout(200)));
    }

    /** The server doesn't say anything, and after a while the app doesn't want to know anymore. */
    static Object vertxCancelled() throws Exception {
        return wait(CLIENT.request(to("GET", Talker.url("/silent?case=vertxCancelled"))).compose(request -> {
            VERTX.setTimer(200, id -> request.reset());
            return seen(request.send());
        }));
    }

    /** More than is kept of a body. */
    static Object vertxBig() throws Exception {
        return wait(CLIENT.request(to("GET", url("/big?kb=300"))).compose(request -> request.send().compose(HttpClientResponse::body)).map(Buffer::length));
    }

    /** The app stops reading for a while, and goes on. */
    static Object vertxPaused() throws Exception {
        Promise<Object> length = Promise.promise();
        CLIENT.request(to("GET", url("/big?kb=300"))).onFailure(length::tryFail).onSuccess(request -> request.send().onFailure(length::tryFail).onSuccess(response -> {
            int[] count = {0};
            response.pause();
            response.handler(data -> count[0] += data.length());
            response.endHandler(end -> length.complete(count[0]));
            VERTX.setTimer(20, id -> response.resume());
        }));
        return wait(length.future());
    }

    /** The app changes its mind about the path once it has a connection. */
    static Object vertxElsewhere() throws Exception {
        String now = "/json?case=vertxElsewhere&now";
        return wait(CLIENT.request(to("GET", url("/nowhere"))).compose(request -> seen(request.setURI(now).send())));
    }

    /** More than there are connections, so that some have to wait. */
    static Object vertxAtTheSameTime() throws Exception {
        String url = url("/json");
        List<Future<Object>> all = new ArrayList<>();
        for (int i = 0; i < 12; i++) all.add(get(CLIENT, to("GET", url)));
        List<Object> seen = new ArrayList<>();
        for (Future<Object> one : all) seen.add(wait(one));
        return seen;
    }

    /** All go out on one connection before the first answer is there. */
    static Object vertxPipelining() throws Exception {
        HttpClient client = held(VERTX.createHttpClient(new HttpClientOptions().setPipelining(true), new PoolOptions().setHttp1MaxSize(1)));
        String slow = url("/slow-ish"), next = url("/json"), last = url("/echo");
        Future<Object> first = get(client, to("GET", slow)), second = get(client, to("GET", next));
        Future<Object> third = client.request(to("POST", last)).compose(request -> seen(request.send("three")));
        return new Object[] {wait(first), wait(second), wait(third)};
    }

    private static String site(String scheme, int port, String name) {
        return scheme + "://localhost:" + port + "/Echo?case=" + name;
    }

    private static Object hello(HttpClient client, String url, String name) throws Exception {
        List<Future<Object>> all = new ArrayList<>();
        for (int i = 0; i < 3; i++) all.add(client.request(to("POST", url).putHeader("X-Case", name)).compose(request -> seen(request.send("hello"))));
        List<Object> seen = new ArrayList<>();
        for (Future<Object> one : all) seen.add(wait(one));
        return seen;
    }

    private static HttpClientOptions http2() {
        return new HttpClientOptions().setProtocolVersion(HttpVersion.HTTP_2);
    }

    /** Asks for HTTP/2 with a request of HTTP/1.1, which the answer to is HTTP/2 already. */
    static Object vertxHttp2() throws Exception {
        return hello(client(http2()), site("http", OnVertx.port(false), "vertxHttp2"), "vertxHttp2");
    }

    static Object vertxHttp2AtOnce() throws Exception {
        return hello(client(http2().setHttp2ClearTextUpgrade(false)), site("http", OnVertx.port(false), "vertxHttp2AtOnce"), "vertxHttp2AtOnce");
    }

    static Object vertxHttp2Secure() throws Exception {
        return hello(client(http2().setSsl(true).setUseAlpn(true).setTrustAll(true)), site("https", OnVertx.port(true), "vertxHttp2Secure"), "vertxHttp2Secure");
    }

    /** The server takes back a request, and the app one that isn't answered. */
    static Object vertxHttp2Reset() throws Exception {
        HttpClient client = client(http2().setHttp2ClearTextUpgrade(false));
        String url = "http://localhost:" + OnVertx.port(false) + "/", by = "?case=vertxHttp2Reset";
        String first = String.valueOf(wait(get(client, to("GET", url + "Reset" + by)).otherwise(Throwable::getMessage)));
        Future<Object> second = client.request(to("GET", url + "Silent" + by)).compose(request -> {
            VERTX.setTimer(100, id -> request.reset(8));
            return seen(request.send());
        });
        return new Object[] {first, wait(second.otherwise(Throwable::getMessage))};
    }

    /** What there was before futures, and still is in version 4. */
    static Object vertxHandlers() throws Exception {
        Promise<Object> body = Promise.promise();
        Handler<AsyncResult<HttpClientRequest>> handler = asked -> asked.result().send().onComplete(answer -> answer.result().body().onComplete(all -> body.complete(all.result().toString())));
        CLIENT.request(to("GET", url("/json"))).onComplete(handler);
        return wait(body.future());
    }

    /** In a context of its own, with a thread that may wait. */
    static Object vertxInWorker() throws Exception {
        Promise<Object> done = Promise.promise();
        String url = url("/json");
        VERTX.getOrCreateContext().executeBlocking(() -> wait(get(CLIENT, to("GET", url)))).onSuccess(done::complete).onFailure(done::fail);
        return wait(done.future());
    }

    static Object vertxWebSocket() throws Exception {
        String[] url = Talker.url("/socket?case=vertxWebSocket").split("(?<=\\d)(?=/)", 2);
        WebSocketConnectOptions options = new WebSocketConnectOptions().setHost("127.0.0.1").setPort(Integer.parseInt(url[0].replaceFirst(".*:", ""))).setURI(url[1]);
        Promise<Object> said = Promise.promise();
        SOCKETS.connect(options).onFailure(said::tryFail).onSuccess(socket -> {
            socket.textMessageHandler(text -> socket.close().onComplete(closed -> said.tryComplete(text)));
            socket.writeTextMessage("hello");
        });
        return wait(said.future());
    }

    static Object vertxWebSocketRefused() throws Exception {
        return wait(SOCKETS.connect(new WebSocketConnectOptions().setHost("127.0.0.1").setPort(9).setURI("/socket?case=vertxWebSocketRefused")));
    }

    /** Two requests at once, on one connection. The server has the second one wait until it is done with the first. */
    static Object vertxPipelined() throws Exception {
        try (Socket socket = new Socket("127.0.0.1", OnVertx.port(false))) {
            socket.setSoTimeout(10_000);
            String first = "GET /Delayed HTTP/1.1\r\nhost: shop\r\nx-case: vertxPipelinedOne\r\n\r\n", second = "GET /Client HTTP/1.1\r\nhost: shop\r\nx-case: vertxPipelinedTwo\r\n\r\n";
            socket.getOutputStream().write((first + second).getBytes(StandardCharsets.US_ASCII));
            StringBuilder all = new StringBuilder();
            // Three calls of the server have this in their response, and it passes them on.
            for (int next; all.toString().split("terse").length < 4 && (next = socket.getInputStream().read()) >= 0; ) all.append((char) next);
            return all.toString().split("HTTP/1.1 201 Created").length - 1;
        }
    }

    static Object vertxWeb() throws Exception {
        return seen(wait(WEB.getAbs(url("/json")).putHeader("X-Of", "the app").send()));
    }

    static Object vertxWebPost() throws Exception {
        return seen(wait(WEB.postAbs(url("/echo")).sendBuffer(Buffer.buffer("one ü"))));
    }

    static Object vertxWebRedirect() throws Exception {
        return seen(wait(WEB.getAbs(url("/moved")).send()));
    }

    static Object vertxWebRefused() throws Exception {
        return wait(WEB.getAbs(Cases.NOBODY + "?case=vertxWebRefused").send());
    }

    static Object vertxWebTooSlow() throws Exception {
        return wait(WEB.getAbs(Talker.url("/silent?case=vertxWebTooSlow")).timeout(200).send());
    }

    static Object vertxWebOfHost() throws Exception {
        String[] parts = Cases.ORIGIN.replaceFirst("http://", "").split(":");
        WebClient client = held(WebClient.create(VERTX, new WebClientOptions().setDefaultHost(parts[0]).setDefaultPort(Integer.parseInt(parts[1]))));
        return seen(wait(client.get("/json?case=vertxWebOfHost").send()));
    }
}
