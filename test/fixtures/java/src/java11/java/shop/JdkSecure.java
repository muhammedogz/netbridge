package shop;

import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpResponse.BodyHandlers;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import javax.net.ssl.SSLContext;

/** The calls of `Secure` with the client that Java has from version 11 on. It isn't compiled with that class. */
final class JdkSecure {
    private JdkSecure() {
    }

    private static Object secure(String method, Object... args) throws Exception {
        Method found = Class.forName("shop.Secure").getDeclaredMethod(method, args.length == 0 ? new Class<?>[0] : new Class<?>[] {String.class});
        found.setAccessible(true);
        return found.invoke(null, args);
    }

    private static HttpRequest.Builder to(String path, String name) throws Exception {
        return HttpRequest.newBuilder(URI.create((String) secure("url", path + "?case=" + name))).header("X-Case", name);
    }

    static Object jdkSecure() throws Exception {
        HttpClient client = HttpClient.newBuilder().sslContext((SSLContext) secure("context")).build();
        HttpResponse<String> got = client.send(to("/Here", "jdkSecure").build(), BodyHandlers.ofString());
        HttpResponse<String> sent = client.send(to("/Echo", "jdkSecure").POST(HttpRequest.BodyPublishers.ofString("hello")).build(), BodyHandlers.ofString());
        return new Object[] {got.version(), got.statusCode(), got.body(), got.headers().firstValue("x-server"), sent.statusCode(), sent.body()};
    }

    /** All over one connection. */
    static Object jdkSecureAtOnce() throws Exception {
        HttpClient client = HttpClient.newBuilder().sslContext((SSLContext) secure("context")).build();
        client.send(to("/Here", "jdkSecureAtOnce").build(), BodyHandlers.discarding());
        List<CompletableFuture<HttpResponse<String>>> calls = new ArrayList<>();
        for (int i = 0; i < 5; i++) calls.add(client.sendAsync(to("/Pool", "jdkSecureAtOnce").build(), BodyHandlers.ofString()));
        List<String> bodies = new ArrayList<>();
        for (CompletableFuture<HttpResponse<String>> call : calls) bodies.add(call.get().version() + " " + call.get().body());
        return bodies;
    }

    static Object jdkSecureProxied() throws Exception {
        HttpClient client = HttpClient.newBuilder().sslContext((SSLContext) secure("context")).proxy(java.net.ProxySelector.of(new java.net.InetSocketAddress("127.0.0.1", Forwarder.port()))).build();
        HttpResponse<String> got = client.send(to("/Here", "jdkSecureProxied").build(), BodyHandlers.ofString());
        return new Object[] {got.version(), got.statusCode(), got.body()};
    }

    static Object jdkSecureUntrusted() throws Exception {
        return HttpClient.newHttpClient().send(to("/Here", "jdkSecureUntrusted").build(), BodyHandlers.ofString()).statusCode();
    }
}
