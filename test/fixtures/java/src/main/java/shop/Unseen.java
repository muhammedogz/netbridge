package shop;

import static shop.Cases.url;

import org.apache.hc.client5.http.async.methods.SimpleHttpRequest;
import org.apache.hc.client5.http.impl.async.CloseableHttpAsyncClient;
import org.apache.hc.client5.http.impl.async.HttpAsyncClients;

/** Calls with a client that netbridge can't see. */
final class Unseen {
    private Unseen() {
    }

    private static Object seen(CloseableHttpAsyncClient client) throws Exception {
        String url = url("/json", "unseen");
        try (CloseableHttpAsyncClient started = client) {
            started.start();
            started.execute(SimpleHttpRequest.create("GET", url), null).get();
            return started.execute(SimpleHttpRequest.create("GET", url), null).get().getBodyText();
        }
    }

    static Object unseenApache5() throws Exception {
        return seen(HttpAsyncClients.createDefault());
    }

    static Object unseenApache5Minimal() throws Exception {
        return seen(HttpAsyncClients.createMinimal());
    }
}
