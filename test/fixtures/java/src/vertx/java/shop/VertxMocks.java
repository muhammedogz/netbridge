package shop;

import static shop.VertxClients.CLIENT;
import static shop.VertxClients.VERTX;
import static shop.VertxClients.to;

import io.vertx.core.buffer.Buffer;
import io.vertx.core.http.HttpClient;
import io.vertx.core.http.HttpClientOptions;
import io.vertx.core.http.HttpVersion;
import io.vertx.ext.web.client.HttpResponse;
import io.vertx.ext.web.client.WebClient;

/** Those of `Mocks` that only this app has. */
public final class VertxMocks {
    private VertxMocks() {
    }

    private static Mocks.Client over(HttpClient client) {
        return (url, timeout) -> (Object[]) VertxClients.wait(client.request(to("POST", url).setTimeout(timeout))
            .compose(request -> request.send("sent").compose(response -> response.body().map(body -> new Object[] {response.statusCode(), response.getHeader("x-mock"), request.absoluteURI(), body.toString()}))));
    }

    public static Mocks.Client vertx() {
        return over(CLIENT);
    }

    /** With a real backend it would talk HTTP/2, and would look for a proxy. */
    public static Mocks.Client http2() {
        return over(VertxClients.held(VERTX.createHttpClient(new HttpClientOptions().setProtocolVersion(HttpVersion.HTTP_2))));
    }

    public static Mocks.Client web() {
        WebClient client = WebClient.wrap(CLIENT);
        return (url, timeout) -> {
            HttpResponse<Buffer> response = VertxClients.wait(client.postAbs(url).timeout(timeout).sendBuffer(Buffer.buffer("sent")));
            return new Object[] {response.statusCode(), response.getHeader("x-mock"), url, response.bodyAsString()};
        };
    }
}
