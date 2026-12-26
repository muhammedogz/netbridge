package shop;

import org.asynchttpclient.Response;

/** Those of `Mocks` that only this app has. */
public final class AsyncMocks {
    private AsyncMocks() {
    }

    public static Mocks.Client ahc() {
        return (url, timeout) -> {
            Response response = AsyncClients.wait(AsyncClients.patient(AsyncClients.CLIENT.preparePost(url).setBody("sent").setFollowRedirect(true), "setReadTimeout", timeout).execute().toCompletableFuture());
            return new Object[] {response.getStatusCode(), response.getHeader("x-mock"), response.getUri(), response.getResponseBody()};
        };
    }
}
