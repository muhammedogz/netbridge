package shop;

import java.time.Duration;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;

@RestController
public class Checkout {
    private static final String APP = "shop";

    private final WebClient client = WebClient.create(System.getenv("ORIGIN"));

    @GetMapping("/checkout")
    Mono<ResponseEntity<String>> checkout() {
        return first().delayElement(Duration.ofMillis(10)).flatMap(first -> second().map(second -> ResponseEntity.ok()
            .contentType(MediaType.APPLICATION_JSON)
            .header("x-app", APP)
            .body("[" + first + "," + second + "]")));
    }

    private Mono<String> first() {
        return client.get().uri("/json?call=first").retrieve().bodyToMono(String.class); // first
    }

    private Mono<String> second() {
        return client.get().uri("/json?call=second").retrieve().bodyToMono(String.class); // second
    }
}
