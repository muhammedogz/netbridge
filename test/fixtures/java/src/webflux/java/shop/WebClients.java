package shop;

import static shop.Cases.url;

import io.netty.handler.codec.http.HttpHeaderNames;
import io.netty.handler.codec.http.HttpMethod;
import io.netty.resolver.DefaultAddressResolverGroup;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.core.io.buffer.DataBufferUtils;
import org.springframework.http.MediaType;
import org.springframework.http.client.reactive.ReactorClientHttpConnector;
import org.springframework.web.reactive.function.BodyInserters;
import org.springframework.web.reactive.function.client.ClientResponse;
import org.springframework.web.reactive.function.client.ExchangeFilterFunctions;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;
import reactor.netty.ByteBufFlux;
import reactor.netty.http.HttpProtocol;
import reactor.netty.http.client.HttpClient;
import reactor.netty.transport.ProxyProvider;

/** Spring's client for reactive apps, and the one of Reactor Netty that it is built on. */
final class WebClients {
    static final HttpClient HTTP = HttpClient.create().resolver(DefaultAddressResolverGroup.INSTANCE);
    static final WebClient CLIENT = over(HTTP);

    private WebClients() {
    }

    static WebClient over(HttpClient client) {
        return WebClient.builder().clientConnector(new ReactorClientHttpConnector(client)).codecs(codecs -> codecs.defaultCodecs().maxInMemorySize(10_000_000)).build();
    }

    static Mono<Object> seen(ClientResponse response) {
        Object[] seen = {response.statusCode().value(), response.headers().contentType(), response.headers().asHttpHeaders().getFirst("Content-Length"), null};
        return response.bodyToMono(String.class).defaultIfEmpty("nothing").map(body -> {
            seen[3] = body;
            return seen;
        });
    }

    static Object webGet() {
        return CLIENT.get().uri(url("/json")).header("X-Of", "the app").exchangeToMono(WebClients::seen).block();
    }

    static Object webRetrieve() {
        return CLIENT.get().uri(url("/json")).retrieve().bodyToMono(String.class).block();
    }

    static Object webProxied() throws IOException {
        InetSocketAddress proxy = (InetSocketAddress) Forwarder.proxy().address();
        return over(HTTP.proxy(to -> to.type(ProxyProvider.Proxy.HTTP).address(proxy))).get().uri(url("/json")).exchangeToMono(WebClients::seen).block();
    }

    static Object webPost() {
        return CLIENT.post().uri(url("/echo")).bodyValue("one ü").exchangeToMono(WebClients::seen).block();
    }

    /** The app takes its time with the body, and what has sent the request is garbage by then. */
    static Object webCollected() {
        return CLIENT.post().uri(url("/echo")).bodyValue("one ü").exchangeToMono(response -> Mono.fromCallable(() -> Cases.collected(() -> CLIENT.get().uri(url("/json")).exchangeToMono(WebClients::seen).block())).subscribeOn(Schedulers.boundedElastic()).zipWith(response.bodyToMono(String.class), (other, body) -> new Object[] {other, body})).block();
    }

    /** Nobody knows how long it will be. */
    static Object webUpload() {
        return CLIENT.put().uri(url("/echo")).contentType(MediaType.TEXT_PLAIN).body(Flux.just("one ", "two").delayElements(Duration.ofMillis(5)), String.class).exchangeToMono(WebClients::seen).block();
    }

    static Object webForm() {
        return CLIENT.post().uri(url("/echo")).body(BodyInserters.fromFormData("a", "b c")).exchangeToMono(WebClients::seen).block();
    }

    static Object webGzip() {
        return over(HTTP.compress(true)).get().uri(url("/gzip")).exchangeToMono(WebClients::seen).block();
    }

    static Object webRedirect() {
        return over(HTTP.followRedirect(true)).get().uri(url("/moved")).exchangeToMono(WebClients::seen).block();
    }

    static Object webNotFound() {
        return CLIENT.get().uri(url("/nowhere")).retrieve().bodyToMono(String.class).block();
    }

    static Object webHead() {
        return CLIENT.head().uri(url("/json")).exchangeToMono(WebClients::seen).block();
    }

    /** Version 1.0 can't read the url of a port with one digit. */
    static Object webRefused() {
        return CLIENT.get().uri(Cases.NOBODY.replace(":9/", ":19/") + "?case=webRefused").retrieve().bodyToMono(String.class).block();
    }

    static Object webClosedByTheServer() {
        return CLIENT.get().uri(url("/boom")).retrieve().bodyToMono(String.class).block();
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object webGivenUp() {
        return CLIENT.get().uri(url("/slow?times=600")).exchangeToFlux(response -> response.body((body, context) -> body.getBody())).map(buffer -> {
            DataBufferUtils.release(buffer);
            return "some";
        }).take(1).blockLast();
    }

    static Object webPassword() {
        return CLIENT.get().uri(url("/private")).exchangeToMono(first -> first.releaseBody().then(CLIENT.mutate().filter(ExchangeFilterFunctions.basicAuthentication("app", "secret")).build().get().uri(url("/private", "webPassword")).exchangeToMono(WebClients::seen))).block();
    }

    static Object webTooSlow() {
        return over(HTTP.responseTimeout(Duration.ofMillis(50))).get().uri(url("/slow?wait=600&times=600")).retrieve().bodyToMono(String.class).block();
    }

    /** The app waits for a while, and the server doesn't say anything. */
    static Object webCancelled() throws IOException {
        return CLIENT.get().uri(Talker.url("/silent?case=webCancelled")).retrieve().bodyToMono(String.class).timeout(Duration.ofMillis(300), Mono.just("late")).block();
    }

    /** More than is kept of a body. */
    static Object webBig() {
        return CLIENT.get().uri(url("/big?kb=300")).retrieve().bodyToMono(byte[].class).block().length;
    }

    /** They change what goes out, or make the call again. */
    static Object webFilters() {
        AtomicInteger count = new AtomicInteger();
        return CLIENT.mutate()
            .filter((request, next) -> next.exchange(org.springframework.web.reactive.function.client.ClientRequest.from(request).header("X-Token", "from the filter").build()))
            .build().get().uri(url("/json")).retrieve().bodyToMono(String.class)
            .doOnNext(body -> {
                if (count.incrementAndGet() < 3) throw new IllegalStateException("again");
            }).retry(5).map(body -> body + count).block();
    }

    /** What it says is subscribed to on another thread, and the second call is made where the first answer comes in. */
    static Object webElsewhere() {
        Mono<String> first = CLIENT.get().uri(url("/json")).retrieve().bodyToMono(String.class).subscribeOn(Schedulers.parallel());
        return first.flatMap(body -> CLIENT.get().uri(url("/terse")).retrieve().bodyToMono(String.class).map(other -> body + other)).toFuture().join();
    }

    static Object webAtTheSameTime() {
        return Flux.range(0, 5).flatMap(i -> CLIENT.get().uri(url("/json")).retrieve().bodyToMono(String.class)).collectList().block();
    }

    private static Mono<Object> seen(HttpClient.ResponseReceiver<?> receiver) {
        return receiver.responseSingle((response, body) -> body.asString().defaultIfEmpty("nothing").map(text -> new Object[] {response.status(), response.version(), response.resourceUrl(), response.fullPath(), response.responseHeaders().get(HttpHeaderNames.CONTENT_TYPE), text}));
    }

    static Object webReactor() {
        return seen(HTTP.headers(headers -> headers.set("X-Of", "the app")).get().uri(url("/json"))).block();
    }

    static Object webReactorBaseUrl() {
        return seen(HTTP.baseUrl(Cases.ORIGIN).post().uri("/echo?case=webReactorBaseUrl").send(ByteBufFlux.fromString(Flux.just("one ", "two"), StandardCharsets.UTF_8, io.netty.buffer.ByteBufAllocator.DEFAULT))).block();
    }

    static Object webReactorDeferred() {
        return seen(HTTP.mapConnect(connection -> connection.delaySubscription(Duration.ofMillis(5))).headersWhen(headers -> Mono.just(headers.set("X-Later", "yes"))).request(HttpMethod.GET).uri(Mono.just(url("/json")))).block();
    }

    /** Over HTTP/2, to a server of the app. */
    static Object webHttp2() throws Exception {
        String url = "http://127.0.0.1:" + OnNetty.port(HttpProtocol.H2C) + "/Echo?case=webHttp2";
        WebClient client = over(HTTP.protocol(HttpProtocol.H2C));
        return Flux.range(0, 2).flatMap(i -> client.post().uri(url).header("X-Case", "webHttp2").bodyValue("hello").exchangeToMono(WebClients::seen)).collectList().block();
    }

    /** Two requests at once, on one connection. The server has the second one wait until it is done with the first. */
    static Object webPipelined() throws IOException {
        try (Socket socket = new Socket("127.0.0.1", OnNetty.port(HttpProtocol.HTTP11))) {
            socket.setSoTimeout(10_000);
            String first = "GET /Delayed HTTP/1.1\r\nhost: shop\r\nx-case: webPipelinedOne\r\n\r\n", second = "GET /Here HTTP/1.1\r\nhost: shop\r\nx-case: webPipelinedTwo\r\n\r\n";
            socket.getOutputStream().write((first + second).getBytes(StandardCharsets.US_ASCII));
            StringBuilder all = new StringBuilder();
            // Three calls of the server have this in their response, and it passes them on.
            for (int next; all.toString().split("terse").length < 4 && (next = socket.getInputStream().read()) >= 0; ) all.append((char) next);
            return all.toString().split("HTTP/1.1 201 Created").length - 1;
        }
    }

    static Object webWebSocket() throws IOException {
        return HTTP.websocket().uri(Talker.url("/socket?case=webWebSocket").replace("http:", "ws:")).handle((in, out) -> out.sendString(Mono.just("hello")).then().thenMany(in.receive().asString().take(1))).blockLast();
    }

}
