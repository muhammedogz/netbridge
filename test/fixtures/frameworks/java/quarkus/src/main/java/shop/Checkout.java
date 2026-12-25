package shop;

import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.core.Response;
import org.eclipse.microprofile.rest.client.inject.RestClient;

/** With the REST client of Quarkus. */
@Path("/checkout")
public class Checkout {
    static final String APP = "shop";

    @RestClient
    Prices prices;

    @GET
    public Response checkout() {
        String first = prices.get("first"); // first
        String second = prices.get("second"); // second
        return Response.ok("[" + first + "," + second + "]", "application/json").header("x-app", APP).build();
    }
}
