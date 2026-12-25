package shop;

import java.util.concurrent.CompletableFuture;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class Checkout {
    private final Prices prices;

    public Checkout(Prices prices) {
        this.prices = prices;
    }

    @GetMapping("/checkout")
    CompletableFuture<ResponseEntity<String>> checkout() {
        String first = prices.first();
        return prices.second().thenApply(second -> ResponseEntity.ok()
            .contentType(MediaType.APPLICATION_JSON)
            .header("x-app", Prices.APP)
            .body("[" + first + "," + second + "]"));
    }
}
