package shop;

import java.util.concurrent.CompletableFuture;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestTemplate;

@Service
public class Prices {
    static final String ORIGIN = System.getenv("ORIGIN");
    static final String APP = "shop";

    String first() {
        return RestClient.create(ORIGIN).get().uri("/json?call=first").retrieve().body(String.class); // first
    }

    @Async
    public CompletableFuture<String> second() {
        String answer = new RestTemplate().getForObject(ORIGIN + "/json?call=second", String.class); // second
        return CompletableFuture.completedFuture(answer);
    }
}
