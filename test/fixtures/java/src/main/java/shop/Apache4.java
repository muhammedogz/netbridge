package shop;

import static shop.Cases.url;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.ArrayList;
import java.util.concurrent.CompletableFuture;
import org.apache.http.HttpEntity;
import org.apache.http.client.config.RequestConfig;
import org.apache.http.client.entity.UrlEncodedFormEntity;
import org.apache.http.client.methods.CloseableHttpResponse;
import org.apache.http.client.methods.HttpGet;
import org.apache.http.client.methods.HttpHead;
import org.apache.http.client.methods.HttpPost;
import org.apache.http.client.methods.HttpPut;
import org.apache.http.client.methods.HttpUriRequest;
import org.apache.http.entity.InputStreamEntity;
import org.apache.http.entity.StringEntity;
import org.apache.http.impl.client.BasicResponseHandler;
import org.apache.http.impl.client.CloseableHttpClient;
import org.apache.http.impl.client.HttpClients;
import org.apache.http.message.BasicNameValuePair;
import org.apache.http.util.EntityUtils;

/** Apache HttpClient 4, which many SDKs still have in them. */
final class Apache4 {
    private static final CloseableHttpClient CLIENT = HttpClients.createDefault();

    private Apache4() {
    }

    private static Object seen(HttpUriRequest request) throws IOException {
        try (CloseableHttpResponse response = CLIENT.execute(request)) {
            HttpEntity entity = response.getEntity();
            String[] about = entity == null ? new String[0] : new String[] {entity.getClass().getSimpleName(), entity.getContentLength() + "", entity.getContentType() + "", entity.getContentEncoding() + ""};
            return new Object[] {response.getStatusLine(), about, entity == null ? null : EntityUtils.toString(entity, StandardCharsets.UTF_8)};
        }
    }

    static Object hc4Get() throws IOException {
        HttpGet request = new HttpGet(url("/json"));
        request.addHeader("X-Of", "the app");
        return seen(request);
    }

    static Object hc4Proxied() throws IOException {
        HttpGet request = new HttpGet(url("/json"));
        request.setConfig(org.apache.http.client.config.RequestConfig.custom().setProxy(new org.apache.http.HttpHost("127.0.0.1", Forwarder.port())).build());
        return seen(request);
    }

    static Object hc4Handler() throws IOException {
        return CLIENT.execute(new HttpGet(url("/json")), new BasicResponseHandler());
    }

    static Object hc4AtTheSameTime() throws Exception {
        List<CompletableFuture<Object>> all = new ArrayList<>();
        for (int i = 0; i < 2; i++) all.add(CompletableFuture.supplyAsync(() -> Cases.resultOf(() -> seen(new HttpGet(url("/json", "hc4AtTheSameTime"))))));
        return new Object[] {all.get(0).get(), all.get(1).get()};
    }

    static Object hc4Post() throws IOException {
        HttpPost request = new HttpPost(url("/echo"));
        request.setEntity(new StringEntity("one ü", StandardCharsets.UTF_8));
        return seen(request);
    }

    /** The app takes its time with the body, and what has sent the request is garbage by then. */
    static Object hc4Collected() throws Exception {
        HttpPost request = new HttpPost(url("/echo"));
        request.setEntity(new StringEntity("one ü", StandardCharsets.UTF_8));
        InputStream body = CLIENT.execute(request).getEntity().getContent();
        return new Object[] {Cases.collected(() -> seen(new HttpGet(url("/json")))), UrlConnections.read(body)};
    }

    static Object hc4Form() throws IOException {
        HttpPost request = new HttpPost(url("/echo"));
        request.setEntity(new UrlEncodedFormEntity(Collections.singletonList(new BasicNameValuePair("a", "b c"))));
        return seen(request);
    }

    /** Nobody knows how long it will be. */
    static Object hc4Upload() throws IOException {
        HttpPut request = new HttpPut(url("/echo"));
        request.setEntity(new InputStreamEntity(new ByteArrayInputStream("one two".getBytes())));
        return seen(request);
    }

    static Object hc4Gzip() throws IOException {
        return seen(new HttpGet(url("/gzip")));
    }

    static Object hc4Redirect() throws IOException {
        return seen(new HttpGet(url("/moved")));
    }

    static Object hc4NotFound() throws IOException {
        return seen(new HttpGet(url("/nowhere")));
    }

    static Object hc4Head() throws IOException {
        return seen(new HttpHead(url("/json")));
    }

    static Object hc4Refused() throws IOException {
        return seen(new HttpGet(Cases.NOBODY + "?case=hc4Refused"));
    }

    static Object hc4ClosedByTheServer() throws IOException {
        return seen(new HttpGet(url("/boom")));
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object hc4GivenUp() throws IOException {
        CloseableHttpResponse response = CLIENT.execute(new HttpGet(url("/slow?times=600")));
        InputStream in = response.getEntity().getContent();
        int first = in.read();
        response.close();
        return first;
    }

    static Object hc4Password() throws IOException {
        org.apache.http.impl.client.BasicCredentialsProvider passwords = new org.apache.http.impl.client.BasicCredentialsProvider();
        passwords.setCredentials(org.apache.http.auth.AuthScope.ANY, new org.apache.http.auth.UsernamePasswordCredentials("app", "secret"));
        try (CloseableHttpClient client = HttpClients.custom().setDefaultCredentialsProvider(passwords).build(); CloseableHttpResponse response = client.execute(new HttpGet(url("/private")))) {
            return EntityUtils.toString(response.getEntity());
        }
    }

    static Object hc4JustEnough() throws IOException {
        return Cases.justEnough(CLIENT.execute(new HttpGet(url("/json"))).getEntity().getContent());
    }

    static Object hc4TooSlow() throws IOException {
        HttpGet request = new HttpGet(url("/slow?times=600"));
        request.setConfig(RequestConfig.custom().setSocketTimeout(50).build());
        try {
            return seen(request);
        } catch (SocketTimeoutException error) {
            return Cases.error(error);
        }
    }

    /** More than is kept of a body. */
    static Object hc4Big() throws IOException {
        return CLIENT.execute(new HttpGet(url("/big?kb=300")), response -> EntityUtils.toByteArray(response.getEntity()).length);
    }
}
