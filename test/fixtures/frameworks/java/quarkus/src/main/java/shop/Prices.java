package shop;

import io.smallrye.mutiny.Uni;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.QueryParam;
import org.eclipse.microprofile.rest.client.inject.RegisterRestClient;

@RegisterRestClient(configKey = "prices")
public interface Prices {
    @GET
    @Path("/json")
    String get(@QueryParam("call") String call);

    @GET
    @Path("/json")
    Uni<String> later(@QueryParam("call") String call);
}
