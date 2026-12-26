package shop;

import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import org.apache.http.client.config.RequestConfig;
import org.apache.http.client.methods.CloseableHttpResponse;
import org.apache.http.client.methods.HttpPost;
import org.apache.http.entity.StringEntity;
import org.apache.http.impl.client.CloseableHttpClient;
import org.apache.http.impl.client.HttpClients;

/** Calls that mock rules apply to, with each of the clients. Prints what the app gets. */
public final class Mocks {
    private Mocks() {
    }

    /** Sends a POST with the text `sent`, and returns the status, a header, the url and the body. */
    interface Client {
        Object[] send(String url, int timeout) throws Exception;
    }

    public static void run(String[] names) throws Exception {
        Map<String, Client> clients = new LinkedHashMap<>();
        clients.put("url", Mocks::url);
        clients.put("ok", Mocks::ok);
        clients.put("ok-async", Mocks::okAsync);
        clients.put("hc4", Mocks::hc4);
        clients.put("hc5", Mocks::hc5);
        for (String[] other : new String[][] {{"jdk", "Jdk", "jdk"}, {"jdk-async", "Jdk", "jdkAsync"}, {"ahc", "Async", "ahc"}, {"aws", "Aws", "aws"}, {"micronaut", "Micronaut", "micronaut"}, {"web", "Web", "web"}, {"reactor", "Web", "reactor"}, {"vertx", "Vertx", "vertx"}, {"vertx-http2", "Vertx", "http2"}, {"vertx-web", "Vertx", "web"}}) {
            try {
                clients.put(other[0], (Client) Class.forName("shop." + other[1] + "Mocks").getMethod(other[2]).invoke(null));
            } catch (ClassNotFoundException | UnsupportedClassVersionError missing) {
                // Another app has them, or Java is too old for that.
            }
        }
        for (String name : names.length > 0 ? names : clients.keySet().toArray(new String[0])) {
            // The first call takes longer than the others.
            clients.get(name).send(Cases.ORIGIN + "/echo", 30000);
            for (String[] one : new String[][] {
                {"answer", Cases.ORIGIN + "/answer", "5000"},
                {"nowhere", "https://nowhere.test/items", "5000"},
                {"refuse", Cases.ORIGIN + "/refuse", "5000"},
                {"refuse-late", Cases.ORIGIN + "/refuse?late", "5000"},
                {"late", Cases.ORIGIN + "/echo?late", "5000"},
                {"too-late", Cases.ORIGIN + "/echo?late", "300"},
                {"moved", Cases.ORIGIN + "/gone", "5000"},
                {"real", Cases.ORIGIN + "/echo", "5000"},
            }) {
                String url = one[1] + (one[1].contains("?") ? "&" : "?") + "by=" + name;
                long start = System.nanoTime();
                String seen = Cases.seenIn(() -> clients.get(name).send(url, Integer.parseInt(one[2])));
                System.out.println(name + " " + one[0] + " " + (System.nanoTime() - start > 1_400_000_000L ? "late" : "in time") + " " + seen);
            }
        }
    }

    private static Object[] url(String url, int timeout) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        connection.setReadTimeout(timeout);
        connection.setRequestProperty("X-Of", "the app");
        try (OutputStream out = connection.getOutputStream()) {
            out.write(UrlConnections.bytes("sent"));
        }
        int status = connection.getResponseCode();
        return new Object[] {status, connection.getHeaderField("x-mock"), connection.getURL(), UrlConnections.read(status < 400 ? connection.getInputStream() : connection.getErrorStream())};
    }

    private static Request requestTo(String url) {
        return new Request.Builder().url(url).post(RequestBody.create(MediaType.parse("text/plain"), "sent")).build();
    }

    private static final OkHttpClient OK = new OkHttpClient();

    private static Object[] seen(okhttp3.Response response) throws IOException {
        try (okhttp3.Response closed = response) {
            return new Object[] {response.code(), response.header("x-mock"), response.request().url(), response.body().string()};
        }
    }

    private static Object[] ok(String url, int timeout) throws IOException {
        return seen(OK.newBuilder().readTimeout(timeout, TimeUnit.MILLISECONDS).build().newCall(requestTo(url)).execute());
    }

    private static Object[] okAsync(String url, int timeout) throws Exception {
        java.util.concurrent.CompletableFuture<Object[]> seen = new java.util.concurrent.CompletableFuture<>();
        OK.newBuilder().readTimeout(timeout, TimeUnit.MILLISECONDS).build().newCall(requestTo(url)).enqueue(new okhttp3.Callback() {
            @Override
            public void onFailure(okhttp3.Call call, IOException error) {
                seen.completeExceptionally(error);
            }

            @Override
            public void onResponse(okhttp3.Call call, okhttp3.Response response) throws IOException {
                seen.complete(seen(response));
            }
        });
        try {
            return seen.get();
        } catch (java.util.concurrent.ExecutionException error) {
            throw (IOException) error.getCause();
        }
    }

    private static String valueOf(org.apache.http.Header header) {
        return header == null ? null : header.getValue();
    }

    private static String valueOf(org.apache.hc.core5.http.Header header) {
        return header == null ? null : header.getValue();
    }

    private static final CloseableHttpClient HC4 = HttpClients.createDefault();

    private static Object[] hc4(String url, int timeout) throws IOException {
        HttpPost request = new HttpPost(url);
        request.setEntity(new StringEntity("sent"));
        request.setConfig(RequestConfig.custom().setSocketTimeout(timeout).build());
        try (CloseableHttpResponse response = HC4.execute(request)) {
            return new Object[] {response.getStatusLine().getStatusCode(), valueOf(response.getFirstHeader("x-mock")), request.getURI(), org.apache.http.util.EntityUtils.toString(response.getEntity())};
        }
    }

    private static final org.apache.hc.client5.http.impl.classic.CloseableHttpClient HC5 = org.apache.hc.client5.http.impl.classic.HttpClients.createDefault();

    private static Object[] hc5(String url, int timeout) throws IOException {
        org.apache.hc.client5.http.classic.methods.HttpPost request = new org.apache.hc.client5.http.classic.methods.HttpPost(url);
        request.setEntity(new org.apache.hc.core5.http.io.entity.StringEntity("sent"));
        request.setConfig(org.apache.hc.client5.http.config.RequestConfig.custom().setResponseTimeout(timeout, TimeUnit.MILLISECONDS).build());
        return HC5.execute(request, response -> new Object[] {response.getCode(), valueOf(response.getFirstHeader("x-mock")), url, org.apache.hc.core5.http.io.entity.EntityUtils.toString(response.getEntity())});
    }
}
