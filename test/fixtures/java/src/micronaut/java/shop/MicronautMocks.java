package shop;

import io.micronaut.core.type.Argument;
import io.micronaut.http.HttpRequest;
import io.micronaut.http.HttpResponse;
import io.micronaut.http.MediaType;
import io.micronaut.http.client.StreamingHttpClient;
import java.time.Duration;

/** Those of `Mocks` that only this app has. */
public final class MicronautMocks {
    private MicronautMocks() {
    }

    public static Mocks.Client micronaut() {
        StreamingHttpClient patient = client(5000), hasty = client(300);
        return (url, timeout) -> {
            HttpResponse<String> response = MicronautClients.wait((timeout > 300 ? patient : hasty).exchange(HttpRequest.POST(url, "sent").contentType(MediaType.TEXT_PLAIN_TYPE), Argument.STRING, Argument.STRING));
            // It doesn't tell where the answer is from.
            return new Object[] {response.code(), response.header("x-mock"), url, response.body()};
        };
    }

    private static StreamingHttpClient client(int timeout) {
        return MicronautClients.client(config -> {
            config.setExceptionOnErrorStatus(false);
            config.setReadTimeout(Duration.ofMillis(timeout));
        });
    }
}
