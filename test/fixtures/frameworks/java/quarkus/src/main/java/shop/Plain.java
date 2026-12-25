package shop;

import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.core.Response;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse.BodyHandlers;

/** With the client of the JDK. */
@Path("/plain")
public class Plain {
    static final String APP = "shop";
    static final HttpClient CLIENT = HttpClient.newHttpClient();

    static HttpRequest json(String call) {
        return HttpRequest.newBuilder(URI.create(System.getenv("ORIGIN") + "/json?call=" + call)).build();
    }

    @GET
    public Response plain() throws Exception {
        String first = CLIENT.send(json("first"), BodyHandlers.ofString()).body(); // first
        String second = CLIENT.send(json("second"), BodyHandlers.ofString()).body(); // second
        return Response.ok("[" + first + "," + second + "]", "application/json").header("x-app", APP).build();
    }
}
