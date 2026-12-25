package shop;

import io.micronaut.http.HttpResponse;
import io.micronaut.http.annotation.Controller;
import io.micronaut.http.annotation.Get;
import io.micronaut.scheduling.TaskExecutors;
import io.micronaut.scheduling.annotation.ExecuteOn;

/** With the client of Micronaut. */
@Controller("/checkout")
public class Checkout {
    static final String APP = "shop";
    private final Prices prices;

    Checkout(Prices prices) {
        this.prices = prices;
    }

    @Get
    @ExecuteOn(TaskExecutors.BLOCKING)
    HttpResponse<String> checkout() {
        String first = prices.get("first"); // first
        String second = prices.get("second"); // second
        return HttpResponse.ok("[" + first + "," + second + "]").header("x-app", APP);
    }
}
