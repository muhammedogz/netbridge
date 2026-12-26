package shop;

import static shop.Cases.url;

import io.micronaut.core.io.buffer.ByteBuffer;
import io.micronaut.core.type.Argument;
import io.micronaut.http.HttpHeaders;
import io.micronaut.http.HttpRequest;
import io.micronaut.http.HttpResponse;
import io.micronaut.http.MediaType;
import io.micronaut.http.client.DefaultHttpClientConfiguration;
import io.micronaut.http.client.ProxyHttpClient;
import io.micronaut.http.client.StreamingHttpClient;
import io.micronaut.http.client.exceptions.HttpClientResponseException;
import io.micronaut.http.netty.NettyHttpResponseBuilder;
import io.micronaut.http.ssl.ClientSslConfiguration;
import io.netty.util.ReferenceCountUtil;
import java.io.Closeable;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.reactivestreams.Publisher;
import reactor.core.Disposable;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

/** The client of Micronaut, in versions 4 and 5. */
final class MicronautClients {
    static final StreamingHttpClient CLIENT = client(config -> {});

    /**
     * When the beginning of an answer is there, in milliseconds: the server sends that at once, but each of these cases
     * has a client of its own that has to get there first, and a machine with much to do takes its time for that.
     */
    private static final long LATER = 1500;

    private MicronautClients() {
    }

    static StreamingHttpClient client(Consumer<DefaultHttpClientConfiguration> change) {
        DefaultHttpClientConfiguration config = new DefaultHttpClientConfiguration();
        config.setNumOfThreads(2);
        // Nothing is to wait for that at the end.
        config.setShutdownQuietPeriod(Duration.ofMillis(1));
        change.accept(config);
        return StreamingHttpClient.create(null, config);
    }

    static <T> T wait(Publisher<T> publisher) throws Exception {
        try {
            return Mono.from(publisher).toFuture().get(20, TimeUnit.SECONDS);
        } catch (ExecutionException error) {
            throw error.getCause() instanceof Exception ? (Exception) error.getCause() : error;
        }
    }

    private static Object[] seen(HttpResponse<String> response) {
        return new Object[] {response.code(), response.reason(), response.header("content-type"), response.header("content-length"), response.header("x-server"), response.body()};
    }

    private static Object[] seen(StreamingHttpClient client, HttpRequest<?> request) throws Exception {
        return seen(wait(client.exchange(request, Argument.STRING, Argument.STRING)));
    }

    private static Object[] seen(HttpRequest<?> request) throws Exception {
        return seen(CLIENT, request);
    }

    private static Object[] seenOnce(Consumer<DefaultHttpClientConfiguration> change, HttpRequest<?>... requests) throws Exception {
        try (StreamingHttpClient client = client(change)) {
            Object[] all = new Object[requests.length];
            for (int i = 0; i < all.length; i++) all[i] = seen(client, requests[i]);
            return all;
        }
    }

    static Object micronautGet() throws Exception {
        return seen(HttpRequest.GET(url("/json")).header("X-Of", "the app"));
    }

    static Object micronautBlocking() throws Exception {
        return seen(CLIENT.toBlocking().exchange(HttpRequest.GET(url("/json")), String.class));
    }

    static Object micronautRetrieved() throws Exception {
        return CLIENT.toBlocking().retrieve(url("/json"));
    }

    static Object micronautPost() throws Exception {
        return seen(HttpRequest.POST(url("/echo"), "one ü").contentType(MediaType.TEXT_PLAIN_TYPE));
    }

    /** Nobody knows how long it will be. */
    static Object micronautUpload() throws Exception {
        return seenOnce(config -> {}, HttpRequest.PUT(url("/echo"), Flux.just("one ", "two").delayElements(Duration.ofMillis(20))).contentType(MediaType.TEXT_PLAIN_TYPE));
    }

    static Object micronautForm() throws Exception {
        return seen(HttpRequest.POST(url("/echo"), Collections.singletonMap("a", "b c")).contentType(MediaType.APPLICATION_FORM_URLENCODED_TYPE));
    }

    static Object micronautGzip() throws Exception {
        return seen(HttpRequest.GET(url("/gzip")).header(HttpHeaders.ACCEPT_ENCODING, "gzip"));
    }

    static Object micronautRedirect() throws Exception {
        return seen(HttpRequest.GET(url("/moved")));
    }

    static Object micronautNoRedirect() throws Exception {
        return seenOnce(config -> config.setFollowRedirects(false), HttpRequest.GET(url("/moved")));
    }

    /** It is an error for the app, but none for the call. */
    static Object micronautNotFound() throws Exception {
        try {
            return seen(HttpRequest.GET(url("/nowhere")));
        } catch (HttpClientResponseException error) {
            return Cases.error(error) + " " + error.getStatus().getCode();
        }
    }

    static Object micronautHead() throws Exception {
        return seen(HttpRequest.HEAD(url("/json")));
    }

    static Object micronautPassword() throws Exception {
        String url = url("/private");
        return seenOnce(config -> config.setExceptionOnErrorStatus(false), HttpRequest.GET(url), HttpRequest.GET(url).basicAuth("app", "secret"));
    }

    static Object micronautProxied() throws Exception {
        InetSocketAddress proxy = new InetSocketAddress("127.0.0.1", Forwarder.port());
        return seenOnce(config -> {
            config.setProxyType(Proxy.Type.HTTP);
            config.setProxyAddress(proxy);
        }, HttpRequest.GET(url("/json")));
    }

    static Object micronautRefused() throws Exception {
        return seen(HttpRequest.GET(Cases.NOBODY + "?case=micronautRefused"));
    }

    /** From 5.3 on the client tries again, since this connection has been there before. */
    static Object micronautClosedByTheServer() throws Exception {
        return seenOnce(config -> {}, HttpRequest.GET(url("/json")), HttpRequest.GET(url("/boom")));
    }

    /** The second one is to go out over the connection of the first, which the server has dropped by then. */
    static Object micronautDropped() throws Exception {
        String url = url("/reset");
        try (StreamingHttpClient client = client(config -> {})) {
            Object[] first = seen(client, HttpRequest.GET(url));
            Thread.sleep(1000);
            return new Object[] {first, seen(client, HttpRequest.GET(url).header(HttpHeaders.CONNECTION, "close"))};
        }
    }

    private static String text(ByteBuffer<?> part) {
        return part.toString(StandardCharsets.UTF_8);
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object micronautGivenUp() throws Exception {
        return wait(Flux.from(CLIENT.dataStream(HttpRequest.GET(url("/slow?times=600")))).map(MicronautClients::text).filter(text -> !text.isEmpty()).take(1)).substring(0, 1);
    }

    static Object micronautInParts() throws Exception {
        return wait(Flux.from(CLIENT.exchangeStream(HttpRequest.GET(url("/big?kb=300")))).map(one -> one.body() == null ? 0 : text(one.body()).length()).reduce(Integer::sum));
    }

    static Object micronautJsonStream() throws Exception {
        return wait(CLIENT.jsonStream(HttpRequest.GET(url("/json")), Map.class));
    }

    /** What a gateway does. */
    static Object micronautPassedOn() throws Exception {
        return wait(Flux.from(((ProxyHttpClient) CLIENT).proxy(HttpRequest.GET(url("/json")))).flatMap(one -> dropped(one).thenReturn(one.code() + " " + one.header("content-type"))));
    }

    /** A gateway would pass the body on to the one who asked. This app has no use for it, and has to say so, or Netty keeps the buffers for good. */
    private static Mono<Void> dropped(HttpResponse<?> response) {
        if (!(response instanceof Closeable)) return Streamed.dropped(response);
        try {
            ((Closeable) response).close();
        } catch (IOException error) {
            return Mono.error(error);
        }
        return Mono.empty();
    }

    /** As Micronaut 4 has it: the body comes piece by piece to the one who asks for it. */
    private static final class Streamed {
        static Mono<Void> dropped(HttpResponse<?> response) {
            return Flux.from(((NettyHttpResponseBuilder) response).toStreamHttpResponse()).doOnNext(ReferenceCountUtil::release).then();
        }
    }

    static Object micronautTooSlow() throws Exception {
        return seenOnce(config -> config.setReadTimeout(Duration.ofMillis(300)), HttpRequest.GET(Talker.url("/silent?case=micronautTooSlow")));
    }

    static Object micronautTooSlowInAll() throws Exception {
        return seenOnce(config -> config.setRequestTimeout(Duration.ofMillis(300)), HttpRequest.GET(Talker.url("/silent?case=micronautTooSlowInAll")));
    }

    static Object micronautTooSlowToEnd() throws Exception {
        return seenOnce(config -> config.setRequestTimeout(Duration.ofMillis(LATER)), HttpRequest.GET(url("/slow?times=600")));
    }

    /** The server doesn't say anything, and after a while the app doesn't want to know anymore. */
    static Object micronautCancelled() throws Exception {
        return cancelled(Talker.url("/silent?case=micronautCancelled"), 300);
    }

    static Object micronautCancelledLater() throws Exception {
        return cancelled(url("/slow?times=600"), LATER);
    }

    private static Object cancelled(String url, long after) throws Exception {
        CompletableFuture<Object> gone = new CompletableFuture<>();
        try (StreamingHttpClient client = client(config -> {})) {
            Disposable sent = Flux.from(client.exchange(HttpRequest.GET(url), String.class)).doOnCancel(() -> gone.complete("cancelled")).subscribe();
            Thread.sleep(after);
            sent.dispose();
            return gone.get(20, TimeUnit.SECONDS);
        }
    }

    /** More than is kept of a body. */
    static Object micronautBig() throws Exception {
        return wait(CLIENT.retrieve(HttpRequest.GET(url("/big?kb=300")))).length();
    }

    /** Each with a request of its own: Micronaut keeps things in there, and trips over that if one goes out several times at once. */
    static Object micronautAtTheSameTime() throws Exception {
        String url = url("/json");
        return wait(Flux.range(0, 12).flatMap(i -> CLIENT.exchange(HttpRequest.GET(url), String.class), 12).map(MicronautClients::seen).collectList());
    }

    /** One call after another, with what the first one has brought. */
    static Object micronautOneByOne() throws Exception {
        String first = url("/json"), second = url("/echo");
        return wait(Mono.from(CLIENT.exchange(HttpRequest.GET(first), String.class))
            .flatMap(answer -> Mono.from(CLIENT.exchange(HttpRequest.POST(second, answer.reason()).contentType(MediaType.TEXT_PLAIN_TYPE), String.class))).map(MicronautClients::seen));
    }

    private static void trusting(DefaultHttpClientConfiguration config, String... versions) {
        ((ClientSslConfiguration) config.getSslConfiguration()).setInsecureTrustAllCertificates(true);
        config.setAlpnModes(List.of(versions));
    }

    private static HttpRequest<?> of(String path, String name) throws Exception {
        return HttpRequest.GET(Secure.url(path + "?case=" + name)).header("X-Case", name);
    }

    /** With HTTP/2 */
    static Object micronautSecure() throws Exception {
        String name = "micronautSecure";
        return seenOnce(config -> trusting(config, "h2", "http/1.1"), of("/Here", name), of("/Here", name),
            HttpRequest.POST(Secure.url("/Echo?case=" + name), "hello").contentType(MediaType.TEXT_PLAIN_TYPE).header("X-Case", name));
    }

    static Object micronautSecureOld() throws Exception {
        return seenOnce(config -> trusting(config, "http/1.1"), of("/Here", "micronautSecureOld"));
    }

    static Object micronautSecureAtOnce() throws Exception {
        String name = "micronautSecureAtOnce";
        try (StreamingHttpClient client = client(config -> trusting(config, "h2", "http/1.1"))) {
            seen(client, of("/Here", name));
            HttpRequest<?> request = of("/Pool", name);
            return wait(Flux.range(0, 5).flatMap(i -> client.exchange(request, String.class)).map(MicronautClients::seen).collectList());
        }
    }

    static Object micronautSecureProxied() throws Exception {
        InetSocketAddress proxy = new InetSocketAddress("127.0.0.1", Forwarder.port());
        return seenOnce(config -> {
            trusting(config, "h2", "http/1.1");
            config.setProxyType(Proxy.Type.HTTP);
            config.setProxyAddress(proxy);
        }, of("/Here", "micronautSecureProxied"));
    }

    static Object micronautUntrusted() throws Exception {
        return seen(HttpRequest.GET(Secure.url("/Here?case=micronautUntrusted")));
    }
}
