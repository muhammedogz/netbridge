package shop;

import static shop.Cases.url;

import java.io.InputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublishers;
import java.net.http.HttpResponse;
import java.net.http.HttpResponse.BodyHandlers;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

/** With the client that the JDK has since Java 11. */
final class JdkClient {
    private static final HttpClient CLIENT = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NORMAL).build();

    private JdkClient() {
    }

    private static HttpRequest.Builder to(String url) {
        return HttpRequest.newBuilder(URI.create(url));
    }

    static Object jdkGet() throws Exception {
        HttpRequest request = to(url("/json") + "#part").header("X-Of", "the app").build();
        HttpResponse<String> response = CLIENT.send(request, BodyHandlers.ofString());
        return new Object[] {response.statusCode(), response.version(), response.uri(), response.request().equals(request), response.headers().firstValue("Content-Type"), response.previousResponse(), response.body(), response.sslSession()};
    }

    static Object jdkProxied() throws Exception {
        HttpClient client = HttpClient.newBuilder().proxy(java.net.ProxySelector.of(new java.net.InetSocketAddress("127.0.0.1", Forwarder.port()))).build();
        return client.send(to(url("/json")).build(), BodyHandlers.ofString()).body();
    }

    static Object jdkAsync() throws Exception {
        return CLIENT.sendAsync(to(url("/json")).build(), BodyHandlers.ofString()).thenApply(HttpResponse::body).join();
    }

    static Object jdkAtTheSameTime() throws Exception {
        HttpRequest request = to(url("/json")).build();
        List<CompletableFuture<String>> all = IntStream.range(0, 3).mapToObj(i -> CLIENT.sendAsync(request, BodyHandlers.ofString()).thenApply(HttpResponse::body)).collect(Collectors.toList());
        return all.stream().map(CompletableFuture::join).collect(Collectors.toList());
    }

    static Object jdkPost() throws Exception {
        return CLIENT.send(to(url("/echo")).POST(BodyPublishers.ofString("one ü")).build(), BodyHandlers.ofString()).body();
    }

    /** The app takes its time with the body, and what has sent the request is garbage by then. */
    static Object jdkCollected() throws Exception {
        InputStream body = CLIENT.send(to(url("/echo")).POST(BodyPublishers.ofString("one ü")).build(), BodyHandlers.ofInputStream()).body();
        return new Object[] {Cases.collected(() -> CLIENT.send(to(url("/json")).build(), BodyHandlers.ofString()).body()), new String(body.readAllBytes(), "UTF-8")};
    }

    /** Nobody knows how long it will be. */
    static Object jdkUpload() throws Exception {
        List<byte[]> parts = List.of("one ".getBytes(), "two".getBytes());
        return CLIENT.send(to(url("/echo")).PUT(BodyPublishers.ofByteArrays(parts)).build(), BodyHandlers.ofString()).body();
    }

    static Object jdkRedirect() throws Exception {
        HttpResponse<String> response = CLIENT.send(to(url("/moved")).build(), BodyHandlers.ofString());
        return new Object[] {response.statusCode(), response.uri().getPath(), response.previousResponse().map(HttpResponse::statusCode), response.body()};
    }

    static Object jdkNotFound() throws Exception {
        HttpResponse<Void> response = CLIENT.send(to(url("/nowhere")).build(), BodyHandlers.discarding());
        return new Object[] {response.statusCode(), response.body()};
    }

    static Object jdkHead() throws Exception {
        HttpResponse<String> response = CLIENT.send(to(url("/json")).method("HEAD", BodyPublishers.noBody()).build(), BodyHandlers.ofString());
        return new Object[] {response.statusCode(), response.body()};
    }

    static Object jdkRefused() throws Exception {
        return CLIENT.send(to(Cases.NOBODY + "?case=jdkRefused").build(), BodyHandlers.ofString());
    }

    static Object jdkRefusedAsync() throws Exception {
        return CLIENT.sendAsync(to(Cases.NOBODY + "?case=jdkRefusedAsync").build(), BodyHandlers.ofString()).handle((response, error) -> Cases.error(error)).join();
    }

    static Object jdkClosedByTheServer() throws Exception {
        return CLIENT.send(to(url("/boom")).POST(BodyPublishers.ofString("x")).build(), BodyHandlers.ofString());
    }

    static Object jdkGivenUp() throws Exception {
        HttpResponse<InputStream> response = CLIENT.send(to(url("/slow?times=600")).build(), BodyHandlers.ofInputStream());
        InputStream in = response.body();
        int first = in.read();
        in.close();
        return new Object[] {first, Cases.resultOf(in::read)};
    }

    static Object jdkPassword() throws Exception {
        HttpClient client = HttpClient.newBuilder().authenticator(new java.net.Authenticator() {
            @Override
            protected java.net.PasswordAuthentication getPasswordAuthentication() {
                return new java.net.PasswordAuthentication("app", "secret".toCharArray());
            }
        }).build();
        HttpResponse<String> response = client.send(to(url("/private")).build(), BodyHandlers.ofString());
        return new Object[] {response.statusCode(), response.body(), response.previousResponse().get().statusCode()};
    }

    static Object jdkJustEnough() throws Exception {
        return Cases.justEnough(CLIENT.send(to(url("/json")).build(), BodyHandlers.ofInputStream()).body());
    }

    static Object jdkTimeout() throws Exception {
        return CLIENT.send(to("http://10.255.255.1/?case=jdkTimeout").timeout(Duration.ofMillis(200)).build(), BodyHandlers.ofString());
    }

    static Object jdkCancelled() throws Exception {
        CompletableFuture<HttpResponse<String>> sent = CLIENT.sendAsync(to(url("/slow?times=20")).build(), BodyHandlers.ofString());
        Thread.sleep(200);
        return new Object[] {sent.cancel(true), Cases.resultOf(sent::join)};
    }

    static Object jdkInputStream() throws Exception {
        try (InputStream in = CLIENT.send(to(url("/big?kb=300")).build(), BodyHandlers.ofInputStream()).body()) {
            return in.readAllBytes().length;
        }
    }

    static Object jdkLines() throws Exception {
        return CLIENT.send(to(url("/json")).build(), BodyHandlers.ofLines()).body().collect(Collectors.toList());
    }

    /** A body that the app reads as a part of the response, in one more thread. */
    static Object jdkMapped() throws Exception {
        HttpResponse.BodyHandler<String> handler = info -> HttpResponse.BodySubscribers.mapping(HttpResponse.BodySubscribers.ofInputStream(), in -> {
            try {
                return new String(in.readAllBytes()).toUpperCase();
            } catch (IOException error) {
                return error.toString();
            }
        });
        return CLIENT.send(to(url("/json")).build(), handler).body();
    }

    static Object jdkOwnSubscriber() throws Exception {
        CompletableFuture<Object> seen = new CompletableFuture<>();
        CLIENT.send(to(url("/json")).build(), info -> HttpResponse.BodySubscribers.fromSubscriber(new Flow.Subscriber<List<ByteBuffer>>() {
            private int count;

            @Override
            public void onSubscribe(Flow.Subscription subscription) {
                subscription.request(Long.MAX_VALUE);
            }

            @Override
            public void onNext(List<ByteBuffer> item) {
                for (ByteBuffer buffer : item) count += buffer.remaining();
            }

            @Override
            public void onError(Throwable error) {
                seen.complete(error);
            }

            @Override
            public void onComplete() {
                seen.complete(count);
            }
        }));
        return seen.get();
    }

    static Object jdkBadRequests() {
        return new Object[] {
            Cases.resultOf(() -> CLIENT.send(null, BodyHandlers.ofString())),
            Cases.resultOf(() -> CLIENT.send(to(url("/json", "jdkBadRequests")).method("CONNECT", BodyPublishers.noBody()).build(), BodyHandlers.ofString())),
            Cases.resultOf(() -> CLIENT.send(to(url("/json", "jdkBadRequests")).build(), info -> {
                throw new IllegalStateException("the app's own");
            })),
        };
    }

    static Object jdkWebSocket() throws Exception {
        CompletableFuture<String> heard = new CompletableFuture<>();
        String url = Talker.url("/socket?case=jdkWebSocket").replace("http:", "ws:");
        try {
            WebSocket socket = CLIENT.newWebSocketBuilder().buildAsync(URI.create(url), new WebSocket.Listener() {
                @Override
                public CompletionStage<?> onText(WebSocket socket, CharSequence data, boolean isLast) {
                    heard.complete(data.toString());
                    return null;
                }
            }).join();
            socket.sendText("hello", true).join();
            return heard.get();
        } catch (Exception error) {
            return Cases.error(error);
        }
    }
}
