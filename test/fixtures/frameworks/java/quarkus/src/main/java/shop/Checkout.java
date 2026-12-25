package shop;

import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.core.Response;
import org.eclipse.microprofile.rest.client.inject.RestClient;

/** With the REST client of Quarkus, which makes the second call once someone waits for it. */
@Path("/checkout")
public class Checkout {
    static final String APP = "shop";

    @RestClient
    Prices prices;

    @GET
    public Response checkout() {
        String first = prices.get("first"); // first
        String second = prices.later("second").await().indefinitely(); // second
        return Response.ok("[" + first + "," + second + "]", "application/json").header("x-app", APP).build();
    }
}
