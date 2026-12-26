package shop;

import static org.asynchttpclient.Dsl.asyncHttpClient;
import static org.asynchttpclient.Dsl.basicAuthRealm;
import static org.asynchttpclient.Dsl.config;
import static org.asynchttpclient.Dsl.proxyServer;
import static shop.Cases.url;

import io.netty.handler.codec.http.HttpHeaders;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.asynchttpclient.AsyncHandler;
import org.asynchttpclient.AsyncHttpClient;
import org.asynchttpclient.BoundRequestBuilder;
import org.asynchttpclient.DefaultAsyncHttpClientConfig;
import org.asynchttpclient.HttpResponseBodyPart;
import org.asynchttpclient.HttpResponseStatus;
import org.asynchttpclient.ListenableFuture;
import org.asynchttpclient.Response;
import org.asynchttpclient.ws.WebSocket;
import org.asynchttpclient.ws.WebSocketListener;
import org.asynchttpclient.ws.WebSocketUpgradeHandler;

/** AsyncHttpClient, in versions 2 and 3. */
final class AsyncClients {
    static final AsyncHttpClient CLIENT = asyncHttpClient(quick());
    private static final ScheduledExecutorService LATER = Executors.newSingleThreadScheduledExecutor(task -> {
        Thread thread = new Thread(task, "later");
        thread.setDaemon(true);
        return thread;
    });

    private AsyncClients() {
    }

    private static DefaultAsyncHttpClientConfig.Builder quick() {
        DefaultAsyncHttpClientConfig.Builder builder = config().setIoThreadsCount(2).setThreadFactory(task -> {
            Thread thread = new Thread(task, "ahc");
            thread.setDaemon(true);
            return thread;
        });
        try {
            // The server closes a connection after five seconds without a request. In that moment the client may just be about to use it.
            return patient(builder, "setPooledConnectionIdleTimeout", 2000);
        } catch (Exception impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /** With a number of milliseconds in version 2, and a duration in version 3. */
    static <T> T patient(T builder, String setter, int milliseconds) throws Exception {
        for (Method method : builder.getClass().getMethods()) {
            if (!method.getName().equals(setter) || method.isBridge()) continue;
            method.setAccessible(true);
            method.invoke(builder, method.getParameterTypes()[0] == int.class ? (Object) milliseconds : Duration.ofMillis(milliseconds));
            return builder;
        }
        throw new NoSuchMethodException(setter);
    }

    static <T> T wait(CompletableFuture<T> future) throws Exception {
        try {
            return future.get(20, TimeUnit.SECONDS);
        } catch (ExecutionException error) {
            throw error.getCause() instanceof Exception ? (Exception) error.getCause() : error;
        }
    }

    private static Object[] seen(Response response) {
        return new Object[] {response.getStatusCode(), response.getStatusText(), response.getContentType(), response.getHeader("content-length"), response.getUri().getPath(), response.getResponseBody(StandardCharsets.UTF_8)};
    }

    private static Object[] seen(BoundRequestBuilder request) throws Exception {
        return seen(wait(request.execute().toCompletableFuture()));
    }

    static Object ahcGet() throws Exception {
        return seen(CLIENT.prepareGet(url("/json")).addHeader("X-Of", "the app"));
    }

    static Object ahcPost() throws Exception {
        return seen(CLIENT.preparePost(url("/echo")).setBody("one ü"));
    }

    /** Nobody knows how long it will be. */
    static Object ahcUpload() throws Exception {
        return seen(CLIENT.preparePut(url("/echo")).addHeader("Content-Type", "text/plain").setBody(new ByteArrayInputStream("one two".getBytes(StandardCharsets.UTF_8))));
    }

    /** Netty has the system send a file by itself. */
    static Object ahcFile() throws Exception {
        File file = File.createTempFile("nb-", ".txt");
        try {
            Files.write(file.toPath(), "from a file".getBytes(StandardCharsets.UTF_8));
            return seen(CLIENT.preparePut(url("/echo")).setBody(file));
        } finally {
            file.delete();
        }
    }

    static Object ahcForm() throws Exception {
        return seen(CLIENT.preparePost(url("/echo")).addFormParam("a", "b c"));
    }

    static Object ahcGzip() throws Exception {
        try (AsyncHttpClient client = asyncHttpClient(quick().setCompressionEnforced(true))) {
            return seen(client.prepareGet(url("/gzip")));
        }
    }

    static Object ahcRedirect() throws Exception {
        return seen(CLIENT.prepareGet(url("/moved")).setFollowRedirect(true));
    }

    static Object ahcNoRedirect() throws Exception {
        return seen(CLIENT.prepareGet(url("/moved")));
    }

    static Object ahcNotFound() throws Exception {
        return seen(CLIENT.prepareGet(url("/nowhere")));
    }

    static Object ahcHead() throws Exception {
        return seen(CLIENT.prepareHead(url("/json")));
    }

    static Object ahcProxied() throws Exception {
        return seen(CLIENT.prepareGet(url("/json")).setProxyServer(proxyServer("127.0.0.1", Forwarder.port())));
    }

    static Object ahcRefused() throws Exception {
        return seen(CLIENT.prepareGet(Cases.NOBODY + "?case=ahcRefused"));
    }

    /** It tries again. */
    static Object ahcClosedByTheServer() throws Exception {
        try (AsyncHttpClient client = asyncHttpClient(quick().setMaxRequestRetry(1))) {
            return seen(client.prepareGet(url("/boom")));
        }
    }

    /** It only sends it once the server has asked for it. */
    static Object ahcPassword() throws Exception {
        return seen(CLIENT.prepareGet(url("/private")).setRealm(basicAuthRealm("app", "secret").setUsePreemptiveAuth(false)));
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object ahcGivenUp() throws Exception {
        return wait(CLIENT.prepareGet(url("/slow?times=600")).execute(new AsyncHandler<Object>() {
            @Override
            public State onStatusReceived(HttpResponseStatus status) {
                return State.CONTINUE;
            }

            @Override
            public State onHeadersReceived(HttpHeaders headers) {
                return State.CONTINUE;
            }

            @Override
            public State onBodyPartReceived(HttpResponseBodyPart part) {
                return part.length() > 0 ? State.ABORT : State.CONTINUE;
            }

            @Override
            public void onThrowable(Throwable error) {
            }

            @Override
            public Object onCompleted() {
                return "some";
            }
        }).toCompletableFuture());
    }

    static Object ahcTooSlow() throws Exception {
        return seen(patient(CLIENT.prepareGet(Talker.url("/silent?case=ahcTooSlow")), "setReadTimeout", 300));
    }

    static Object ahcTooSlowInAll() throws Exception {
        return seen(patient(CLIENT.prepareGet(url("/slow?times=600")), "setRequestTimeout", 300));
    }

    /** The server doesn't say anything, and after a while the app doesn't want to know anymore. */
    static Object ahcCancelled() throws Exception {
        ListenableFuture<Response> sent = CLIENT.prepareGet(Talker.url("/silent?case=ahcCancelled")).execute();
        LATER.schedule(() -> sent.cancel(true), 200, TimeUnit.MILLISECONDS);
        return seen(wait(sent.toCompletableFuture()));
    }

    /** More than is kept of a body. */
    static Object ahcBig() throws Exception {
        return wait(CLIENT.prepareGet(url("/big?kb=300")).execute().toCompletableFuture()).getResponseBody().length();
    }

    static Object ahcAtTheSameTime() throws Exception {
        String url = url("/json");
        List<ListenableFuture<Response>> all = new ArrayList<>();
        for (int i = 0; i < 12; i++) all.add(CLIENT.prepareGet(url).execute());
        List<Object> seen = new ArrayList<>();
        for (ListenableFuture<Response> one : all) seen.add(seen(wait(one.toCompletableFuture())));
        return seen;
    }

    /** One call after another, with what the first one has brought. */
    static Object ahcOneByOne() throws Exception {
        String first = url("/json"), second = url("/echo");
        return wait(CLIENT.prepareGet(first).execute().toCompletableFuture().thenCompose(answer -> CLIENT.preparePost(second).setBody(answer.getStatusText()).execute().toCompletableFuture()).thenApply(AsyncClients::seen));
    }

    private static AsyncHttpClient trusting() throws Exception {
        return asyncHttpClient(quick().setUseInsecureTrustManager(true));
    }

    private static BoundRequestBuilder of(BoundRequestBuilder request, String name) {
        return request.addHeader("X-Case", name);
    }

    /** Version 3 does it with HTTP/2. */
    static Object ahcSecure() throws Exception {
        try (AsyncHttpClient client = trusting()) {
            Object[] first = seen(of(client.prepareGet(Secure.url("/Here?case=ahcSecure")), "ahcSecure"));
            return new Object[] {first, seen(of(client.preparePost(Secure.url("/Echo?case=ahcSecure")).setBody("hello"), "ahcSecure"))};
        }
    }

    static Object ahcSecureAtOnce() throws Exception {
        try (AsyncHttpClient client = trusting()) {
            seen(of(client.prepareGet(Secure.url("/Here?case=ahcSecureAtOnce")), "ahcSecureAtOnce"));
            List<ListenableFuture<Response>> all = new ArrayList<>();
            for (int i = 0; i < 5; i++) all.add(of(client.prepareGet(Secure.url("/Pool?case=ahcSecureAtOnce")), "ahcSecureAtOnce").execute());
            List<Object> seen = new ArrayList<>();
            for (ListenableFuture<Response> one : all) seen.add(seen(wait(one.toCompletableFuture())));
            return seen;
        }
    }

    static Object ahcSecureProxied() throws Exception {
        try (AsyncHttpClient client = trusting()) {
            return seen(of(client.prepareGet(Secure.url("/Here?case=ahcSecureProxied")), "ahcSecureProxied").setProxyServer(proxyServer("127.0.0.1", Forwarder.port())));
        }
    }

    static Object ahcUntrusted() throws Exception {
        return seen(CLIENT.prepareGet(Secure.url("/Here?case=ahcUntrusted")));
    }

    static Object ahcWebSocket() throws Exception {
        CompletableFuture<Object> said = new CompletableFuture<>();
        WebSocketUpgradeHandler handler = new WebSocketUpgradeHandler.Builder().addWebSocketListener(new WebSocketListener() {
            @Override
            public void onOpen(WebSocket socket) {
                socket.sendTextFrame("hello");
            }

            @Override
            public void onTextFrame(String text, boolean isLast, int more) {
                said.complete(text);
            }

            @Override
            public void onClose(WebSocket socket, int code, String reason) {
            }

            @Override
            public void onError(Throwable error) {
                said.completeExceptionally(error);
            }
        }).build();
        WebSocket socket = wait(CLIENT.prepareGet(Talker.url("/socket?case=ahcWebSocket").replace("http:", "ws:")).execute(handler).toCompletableFuture());
        Object text = wait(said);
        socket.sendCloseFrame();
        return text;
    }
}
