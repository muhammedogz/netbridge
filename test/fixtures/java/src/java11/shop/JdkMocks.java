package shop;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublishers;
import java.net.http.HttpResponse;
import java.net.http.HttpResponse.BodyHandlers;
import java.time.Duration;
import java.util.concurrent.ExecutionException;

/** The same with the client of the JDK. */
public final class JdkMocks {
    private static final HttpClient CLIENT = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NORMAL).build();

    private JdkMocks() {
    }

    private static HttpRequest requestTo(String url, int timeout) {
        return HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofMillis(timeout)).POST(BodyPublishers.ofString("sent")).build();
    }

    private static Object[] seen(HttpResponse<String> response) {
        return new Object[] {response.statusCode(), response.headers().firstValue("x-mock").orElse(null), response.uri(), response.request().uri(), response.version(), response.body()};
    }

    public static Mocks.Client jdk() {
        return (url, timeout) -> seen(CLIENT.send(requestTo(url, timeout), BodyHandlers.ofString()));
    }

    public static Mocks.Client jdkAsync() {
        return (url, timeout) -> {
            try {
                return seen(CLIENT.sendAsync(requestTo(url, timeout), BodyHandlers.ofString()).get());
            } catch (ExecutionException error) {
                throw (Exception) error.getCause();
            }
        };
    }
}
