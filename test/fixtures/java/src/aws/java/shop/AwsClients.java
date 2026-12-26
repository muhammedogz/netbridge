package shop;

import static shop.Cases.url;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.reactivestreams.Publisher;
import org.reactivestreams.Subscriber;
import org.reactivestreams.Subscription;
import software.amazon.awssdk.http.Protocol;
import software.amazon.awssdk.http.ProtocolNegotiation;
import software.amazon.awssdk.http.SdkHttpConfigurationOption;
import software.amazon.awssdk.http.SdkHttpMethod;
import software.amazon.awssdk.http.SdkHttpRequest;
import software.amazon.awssdk.http.SdkHttpResponse;
import software.amazon.awssdk.http.async.AsyncExecuteRequest;
import software.amazon.awssdk.http.async.SdkAsyncHttpClient;
import software.amazon.awssdk.http.async.SdkAsyncHttpResponseHandler;
import software.amazon.awssdk.http.async.SdkHttpContentPublisher;
import software.amazon.awssdk.http.nio.netty.NettyNioAsyncHttpClient;
import software.amazon.awssdk.http.nio.netty.ProxyConfiguration;
import software.amazon.awssdk.utils.AttributeMap;

/** The client on Netty of the AWS SDK, as the clients for S3 and all the others use it. */
final class AwsClients {
    /** The server closes a connection after five seconds without a request. In that moment the client may just be about to use it. */
    static final SdkAsyncHttpClient CLIENT = NettyNioAsyncHttpClient.builder().connectionMaxIdleTime(Duration.ofSeconds(2)).build();
    private static final ScheduledExecutorService LATER = Executors.newSingleThreadScheduledExecutor(task -> {
        Thread thread = new Thread(task, "later");
        thread.setDaemon(true);
        return thread;
    });

    private AwsClients() {
    }

    /** Sends these texts one after another. */
    static final class Texts implements SdkHttpContentPublisher {
        private final String[] texts;
        private final boolean hasLength;

        Texts(boolean hasLength, String... texts) {
            this.hasLength = hasLength;
            this.texts = texts;
        }

        @Override
        public Optional<Long> contentLength() {
            long length = 0;
            for (String text : texts) length += text.getBytes(StandardCharsets.UTF_8).length;
            return hasLength ? Optional.of(length) : Optional.empty();
        }

        @Override
        public void subscribe(Subscriber<? super ByteBuffer> to) {
            to.onSubscribe(new Subscription() {
                private int next;

                @Override
                public void request(long count) {
                    for (; count > 0 && next < texts.length; count--) to.onNext(ByteBuffer.wrap(texts[next++].getBytes(StandardCharsets.UTF_8)));
                    if (next++ == texts.length) to.onComplete();
                }

                @Override
                public void cancel() {
                    next = texts.length + 1;
                }
            });
        }
    }

    /** Collects a response, or some of it. */
    static final class Answer implements SdkAsyncHttpResponseHandler, Subscriber<ByteBuffer> {
        final ByteArrayOutputStream body = new ByteArrayOutputStream();
        private final int enough;
        final CompletableFuture<Object> done = new CompletableFuture<>();
        SdkHttpResponse response;
        private Subscription subscription;

        Answer(int enough) {
            this.enough = enough;
        }

        @Override
        public void onHeaders(SdkHttpResponse response) {
            this.response = response;
        }

        @Override
        public void onStream(Publisher<ByteBuffer> stream) {
            stream.subscribe(this);
        }

        @Override
        public void onSubscribe(Subscription subscription) {
            this.subscription = subscription;
            subscription.request(1);
        }

        @Override
        public void onNext(ByteBuffer data) {
            while (data.hasRemaining()) body.write(data.get());
            if (body.size() < enough) subscription.request(1);
            else if (done.complete("some")) subscription.cancel();
        }

        @Override
        public void onError(Throwable error) {
            done.completeExceptionally(error);
        }

        @Override
        public void onComplete() {
            done.complete(null);
        }

        String text() {
            return new String(body.toByteArray(), StandardCharsets.UTF_8);
        }

        Object[] seen() {
            return new Object[] {response.statusCode(), response.statusText().orElse(null), response.firstMatchingHeader("content-type").orElse(null), response.firstMatchingHeader("content-length").orElse(null), text()};
        }
    }

    static <T> T wait(CompletableFuture<T> future) throws Exception {
        try {
            return future.get(20, TimeUnit.SECONDS);
        } catch (ExecutionException error) {
            throw error.getCause() instanceof Exception ? (Exception) error.getCause() : error;
        }
    }

    static SdkHttpRequest.Builder to(String method, String url) {
        URI uri = URI.create(url);
        return SdkHttpRequest.builder().method(SdkHttpMethod.fromValue(method)).uri(uri);
    }

    static CompletableFuture<Void> send(SdkAsyncHttpClient client, SdkHttpRequest.Builder request, SdkHttpContentPublisher body, Answer answer) {
        body.contentLength().ifPresent(length -> {
            if (length > 0) request.putHeader("Content-Length", String.valueOf(length));
        });
        if (!body.contentLength().isPresent()) request.putHeader("Transfer-Encoding", "chunked");
        return client.execute(AsyncExecuteRequest.builder().request(request.build()).requestContentPublisher(body).responseHandler(answer).build());
    }

    static Object[] send(SdkAsyncHttpClient client, SdkHttpRequest.Builder request, SdkHttpContentPublisher body) throws Exception {
        Answer answer = new Answer(Integer.MAX_VALUE);
        wait(send(client, request, body, answer));
        wait(answer.done);
        return answer.seen();
    }

    private static Object get(SdkHttpRequest.Builder request) throws Exception {
        return send(CLIENT, request, new Texts(true));
    }

    static Object awsGet() throws Exception {
        return get(to("GET", url("/json")).putHeader("X-Of", "the app"));
    }

    static Object awsPost() throws Exception {
        return send(CLIENT, to("POST", url("/echo")), new Texts(true, "one ü"));
    }

    /** Nobody knows how long it will be, and it goes out piece by piece. */
    static Object awsUpload() throws Exception {
        return send(CLIENT, to("PUT", url("/echo")).putHeader("Content-Type", "text/plain"), new Texts(false, "one ", "two"));
    }

    static Object awsForm() throws Exception {
        return send(CLIENT, to("POST", url("/echo")).putHeader("Content-Type", "application/x-www-form-urlencoded"), new Texts(true, "a=b+c"));
    }

    static Object awsNotFound() throws Exception {
        return get(to("GET", url("/nowhere")));
    }

    static Object awsHead() throws Exception {
        return get(to("HEAD", url("/json")));
    }

    /** The SDK doesn't follow it by itself. */
    static Object awsRedirect() throws Exception {
        return get(to("GET", url("/moved")));
    }

    /** It would look for the proxy with CONNECT if this were HTTPS. */
    static Object awsProxied() throws Exception {
        ProxyConfiguration proxy = ProxyConfiguration.builder().scheme("http").host("127.0.0.1").port(Forwarder.port()).build();
        try (SdkAsyncHttpClient client = NettyNioAsyncHttpClient.builder().proxyConfiguration(proxy).build()) {
            return send(client, to("GET", url("/json")), new Texts(true));
        }
    }

    static Object awsRefused() throws Exception {
        return get(to("GET", Cases.NOBODY + "?case=awsRefused"));
    }

    static Object awsClosedByTheServer() throws Exception {
        return get(to("GET", url("/boom")));
    }

    static Object awsPassword() throws Exception {
        String url = url("/private");
        return new Object[] {get(to("GET", url)), get(to("GET", url).putHeader("Authorization", "Basic YXBwOnNlY3JldA=="))};
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object awsGivenUp() throws Exception {
        Answer answer = new Answer(1);
        send(CLIENT, to("GET", url("/slow?times=600")), new Texts(true), answer);
        return wait(answer.done);
    }

    private static SdkAsyncHttpClient impatient() {
        return NettyNioAsyncHttpClient.builder().readTimeout(Duration.ofMillis(300)).build();
    }

    static Object awsTooSlow() throws Exception {
        try (SdkAsyncHttpClient client = impatient()) {
            return send(client, to("GET", Talker.url("/silent?case=awsTooSlow")), new Texts(true));
        }
    }

    /** The server doesn't say anything, and after a while the app doesn't want to know anymore. */
    static Object awsCancelled() throws Exception {
        CompletableFuture<Void> sent = send(CLIENT, to("GET", Talker.url("/silent?case=awsCancelled")), new Texts(true), new Answer(1));
        LATER.schedule(() -> sent.cancel(false), 200, TimeUnit.MILLISECONDS);
        try {
            return wait(sent);
        } catch (CancellationException error) {
            return "cancelled";
        }
    }

    /** More than is kept of a body. */
    static Object awsBig() throws Exception {
        return String.valueOf(send(CLIENT, to("GET", url("/big?kb=300")), new Texts(true))[4]).length();
    }

    /** More than there are connections, so that some have to wait. */
    static Object awsAtTheSameTime() throws Exception {
        String url = url("/json");
        try (SdkAsyncHttpClient client = NettyNioAsyncHttpClient.builder().maxConcurrency(3).build()) {
            List<Answer> answers = new ArrayList<>();
            List<CompletableFuture<Void>> all = new ArrayList<>();
            for (int i = 0; i < 12; i++) {
                answers.add(new Answer(Integer.MAX_VALUE));
                all.add(send(client, to("GET", url), new Texts(true), answers.get(i)));
            }
            List<Object> seen = new ArrayList<>();
            for (int i = 0; i < 12; i++) {
                wait(all.get(i));
                wait(answers.get(i).done);
                seen.add(answers.get(i).seen());
            }
            return seen;
        }
    }

    /** All that the SDK has for a service gets an answer of a handler on another thread, and may call again from there. */
    static Object awsFromTheHandler() throws Exception {
        String first = url("/json"), second = url("/echo");
        Answer answer = new Answer(Integer.MAX_VALUE), next = new Answer(Integer.MAX_VALUE);
        CompletableFuture<Void> both = send(CLIENT, to("GET", first), new Texts(true), answer).thenCompose(done -> send(CLIENT, to("POST", second), new Texts(true, "next"), next));
        wait(both);
        wait(next.done);
        return new Object[] {answer.seen(), next.seen()};
    }

    /** Calls over TLS, one after another on the same connection. Tomcat closes that after one with a body if it is HTTP/2. */
    private static Object secure(NettyNioAsyncHttpClient.Builder builder, String name) throws Exception {
        AttributeMap trust = AttributeMap.builder().put(SdkHttpConfigurationOption.TRUST_ALL_CERTIFICATES, true).build();
        try (SdkAsyncHttpClient client = builder.buildWithDefaults(trust)) {
            List<Object> seen = new ArrayList<>();
            for (int i = 0; i < 2; i++) seen.add(send(client, to("GET", Secure.url("/Here?case=" + name)).putHeader("X-Case", name), new Texts(true)));
            seen.add(send(client, to("POST", Secure.url("/Echo?case=" + name)).putHeader("X-Case", name), new Texts(true, "hello")));
            return seen;
        }
    }

    static Object awsSecure() throws Exception {
        return secure(NettyNioAsyncHttpClient.builder(), "awsSecure");
    }

    static Object awsHttp2() throws Exception {
        return secure(NettyNioAsyncHttpClient.builder().protocol(Protocol.HTTP2).protocolNegotiation(ProtocolNegotiation.ALPN), "awsHttp2");
    }

    static Object awsUntrusted() throws Exception {
        return get(to("GET", Secure.url("/Here?case=awsUntrusted")));
    }
}
