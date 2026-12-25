package shop;

import static shop.Cases.url;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.TimeUnit;
import org.apache.hc.client5.http.classic.methods.HttpGet;
import org.apache.hc.client5.http.classic.methods.HttpHead;
import org.apache.hc.client5.http.classic.methods.HttpPost;
import org.apache.hc.client5.http.classic.methods.HttpPut;
import org.apache.hc.client5.http.classic.methods.HttpUriRequestBase;
import org.apache.hc.client5.http.config.RequestConfig;
import org.apache.hc.client5.http.entity.UrlEncodedFormEntity;
import org.apache.hc.client5.http.impl.classic.CloseableHttpClient;
import org.apache.hc.client5.http.impl.classic.HttpClients;
import org.apache.hc.core5.http.ContentType;
import org.apache.hc.core5.http.HttpEntity;
import org.apache.hc.core5.http.io.entity.EntityUtils;
import org.apache.hc.core5.http.io.entity.InputStreamEntity;
import org.apache.hc.core5.http.io.entity.StringEntity;
import org.apache.hc.core5.http.message.BasicNameValuePair;

/** Apache HttpClient 5. Spring's RestClient takes it if it is there. */
final class Apache5 {
    private static final CloseableHttpClient CLIENT = HttpClients.createDefault();

    private Apache5() {
    }

    private static Object seen(HttpUriRequestBase request) throws IOException {
        return CLIENT.execute(request, response -> {
            HttpEntity entity = response.getEntity();
            String[] about = entity == null ? new String[0] : new String[] {entity.getClass().getSimpleName(), entity.getContentLength() + "", entity.getContentType(), entity.getContentEncoding()};
            return new Object[] {response.getCode(), response.getReasonPhrase(), response.getVersion(), about, entity == null ? null : EntityUtils.toString(entity, StandardCharsets.UTF_8)};
        });
    }

    static Object hc5Get() throws IOException {
        HttpGet request = new HttpGet(url("/json"));
        request.addHeader("X-Of", "the app");
        return seen(request);
    }

    static Object hc5Proxied() throws IOException {
        HttpGet request = new HttpGet(url("/json"));
        request.setConfig(org.apache.hc.client5.http.config.RequestConfig.custom().setProxy(new org.apache.hc.core5.http.HttpHost("127.0.0.1", Forwarder.port())).build());
        return seen(request);
    }

    static Object hc5Post() throws IOException {
        HttpPost request = new HttpPost(url("/echo"));
        request.setEntity(new StringEntity("one ü", StandardCharsets.UTF_8));
        return seen(request);
    }

    /** The app takes its time with the body, and what has sent the request is garbage by then. */
    @SuppressWarnings("deprecation")
    static Object hc5Collected() throws Exception {
        HttpPost request = new HttpPost(url("/echo"));
        request.setEntity(new StringEntity("one ü", StandardCharsets.UTF_8));
        InputStream body = CLIENT.execute(request).getEntity().getContent();
        return new Object[] {Cases.collected(() -> seen(new HttpGet(url("/json")))), UrlConnections.read(body)};
    }

    static Object hc5Form() throws IOException {
        HttpPost request = new HttpPost(url("/echo"));
        request.setEntity(new UrlEncodedFormEntity(Collections.singletonList(new BasicNameValuePair("a", "b c"))));
        return seen(request);
    }

    /** Nobody knows how long it will be. */
    static Object hc5Upload() throws IOException {
        HttpPut request = new HttpPut(url("/echo"));
        request.setEntity(new InputStreamEntity(new ByteArrayInputStream("one two".getBytes()), ContentType.TEXT_PLAIN));
        return seen(request);
    }

    static Object hc5Gzip() throws IOException {
        return seen(new HttpGet(url("/gzip")));
    }

    static Object hc5Redirect() throws IOException {
        return seen(new HttpGet(url("/moved")));
    }

    static Object hc5NotFound() throws IOException {
        return seen(new HttpGet(url("/nowhere")));
    }

    static Object hc5Head() throws IOException {
        return seen(new HttpHead(url("/json")));
    }

    static Object hc5Refused() throws IOException {
        return seen(new HttpGet(Cases.NOBODY + "?case=hc5Refused"));
    }

    static Object hc5ClosedByTheServer() throws IOException {
        return seen(new HttpPost(url("/boom")));
    }

    /** The app reads a little, and has enough. The client reads the rest, so that it can use the connection again. */
    @SuppressWarnings("deprecation")
    static Object hc5GivenUp() throws IOException {
        org.apache.hc.client5.http.impl.classic.CloseableHttpResponse response = CLIENT.execute(new HttpGet(url("/slow?times=3")));
        InputStream in = response.getEntity().getContent();
        int first = in.read();
        response.close();
        return first;
    }

    static Object hc5Password() throws IOException {
        org.apache.hc.client5.http.impl.auth.BasicCredentialsProvider passwords = new org.apache.hc.client5.http.impl.auth.BasicCredentialsProvider();
        passwords.setCredentials(new org.apache.hc.client5.http.auth.AuthScope(null, -1), new org.apache.hc.client5.http.auth.UsernamePasswordCredentials("app", "secret".toCharArray()));
        try (CloseableHttpClient client = HttpClients.custom().setDefaultCredentialsProvider(passwords).build()) {
            return client.execute(new HttpGet(url("/private")), response -> EntityUtils.toString(response.getEntity()));
        }
    }

    @SuppressWarnings("deprecation")
    static Object hc5JustEnough() throws IOException {
        return Cases.justEnough(CLIENT.execute(new HttpGet(url("/json"))).getEntity().getContent());
    }

    static Object hc5TooSlow() throws IOException {
        HttpGet request = new HttpGet(url("/slow?times=600"));
        request.setConfig(RequestConfig.custom().setResponseTimeout(50, TimeUnit.MILLISECONDS).build());
        return seen(request);
    }

    /** More than is kept of a body. */
    static Object hc5Big() throws IOException {
        return CLIENT.execute(new HttpGet(url("/big?kb=300")), response -> EntityUtils.toByteArray(response.getEntity()).length);
    }
}
