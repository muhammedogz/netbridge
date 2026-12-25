package shop;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import reactor.core.publisher.Mono;
import reactor.netty.ByteBufFlux;
import reactor.netty.http.client.HttpClient;

/** Those of `Mocks` that only this app has. */
public final class WebMocks {
    private WebMocks() {
    }

    /** It says nothing about the request. */
    public static Mocks.Client web() {
        return (url, timeout) -> WebClients.over(WebClients.HTTP.responseTimeout(Duration.ofMillis(timeout))).post().uri(url).bodyValue("sent")
            .exchangeToMono(response -> response.bodyToMono(String.class).defaultIfEmpty("").map(body -> new Object[] {response.statusCode().value(), response.headers().asHttpHeaders().getFirst("x-mock"), url, body})).block();
    }

    public static Mocks.Client reactor() {
        HttpClient client = WebClients.HTTP.followRedirect(true);
        return (url, timeout) -> client.responseTimeout(Duration.ofMillis(timeout)).post().uri(url)
            .send(ByteBufFlux.fromString(Mono.just("sent"), StandardCharsets.UTF_8, io.netty.buffer.ByteBufAllocator.DEFAULT))
            .responseSingle((response, body) -> body.asString().defaultIfEmpty("").map(text -> new Object[] {response.status().code(), response.responseHeaders().get("x-mock"), response.resourceUrl(), text})).block();
    }
}
