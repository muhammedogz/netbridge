package shop;

import io.micronaut.http.annotation.Get;
import io.micronaut.http.annotation.QueryValue;
import io.micronaut.http.client.annotation.Client;

@Client("${ORIGIN}")
public interface Prices {
    @Get("/json")
    String get(@QueryValue String call);
}
