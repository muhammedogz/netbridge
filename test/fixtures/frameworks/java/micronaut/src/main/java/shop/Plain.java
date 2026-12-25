package shop;

import io.micronaut.http.HttpResponse;
import io.micronaut.http.annotation.Controller;
import io.micronaut.http.annotation.Get;
import io.micronaut.scheduling.TaskExecutors;
import io.micronaut.scheduling.annotation.ExecuteOn;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse.BodyHandlers;

/** With the client of the JDK. */
@Controller("/plain")
public class Plain {
    static final String APP = "shop";
    static final HttpClient CLIENT = HttpClient.newHttpClient();

    static HttpRequest json(String call) {
        return HttpRequest.newBuilder(URI.create(System.getenv("ORIGIN") + "/json?call=" + call)).build();
    }

    @Get
    @ExecuteOn(TaskExecutors.BLOCKING)
    HttpResponse<String> plain() throws Exception {
        String first = CLIENT.send(json("first"), BodyHandlers.ofString()).body(); // first
        String second = CLIENT.send(json("second"), BodyHandlers.ofString()).body(); // second
        return HttpResponse.ok("[" + first + "," + second + "]").header("x-app", APP);
    }
}
