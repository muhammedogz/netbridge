package shop;

import static shop.Cases.url;

import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.BufferedSink;

/** Also what Retrofit and many SDKs send with. */
final class OkHttp {
    private static final OkHttpClient CLIENT = new OkHttpClient();
    private static final MediaType TEXT = MediaType.parse("text/plain; charset=utf-8");

    private OkHttp() {
    }

    private static Request.Builder to(String url) {
        return new Request.Builder().url(url);
    }

    private static Object seen(Response response) throws IOException {
        try (Response closed = response) {
            return new Object[] {response.code(), response.message(), response.protocol(), response.header("Content-Type"), response.request().url(), response.body().contentLength(), response.body().getClass().getSimpleName(), response.body().string()};
        }
    }

    static Object okGet() throws IOException {
        return seen(CLIENT.newCall(to(url("/json")).header("X-Of", "the app").build()).execute());
    }

    static Object okProxied() throws IOException {
        return seen(CLIENT.newBuilder().proxy(Forwarder.proxy()).build().newCall(to(url("/json")).build()).execute());
    }

    private static CompletableFuture<Object> enqueue(OkHttpClient client, Request request) {
        CompletableFuture<Object> result = new CompletableFuture<>();
        client.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException error) {
                result.complete(Cases.error(error));
            }

            @Override
            public void onResponse(Call call, Response response) throws IOException {
                result.complete(seen(response));
            }
        });
        return result;
    }

    static Object okEnqueue() throws Exception {
        CompletableFuture<Object> first = enqueue(CLIENT, to(url("/json")).build()), second = enqueue(CLIENT, to(url("/json")).build());
        return new Object[] {first.get(), second.get()};
    }

    static Object okPost() throws IOException {
        return seen(CLIENT.newCall(to(url("/echo")).post(RequestBody.create(TEXT, "one ü")).build()).execute());
    }

    /** The app takes its time with the body, and what has sent the request is garbage by then. */
    static Object okCollected() throws Exception {
        try (Response response = CLIENT.newCall(to(url("/echo")).post(RequestBody.create(TEXT, "one ü")).build()).execute()) {
            return new Object[] {Cases.collected(() -> seen(CLIENT.newCall(to(url("/json")).build()).execute())), response.body().string()};
        }
    }

    /** Nobody knows how long it will be. */
    static Object okUpload() throws IOException {
        return seen(CLIENT.newCall(to(url("/echo")).put(new RequestBody() {
            @Override
            public MediaType contentType() {
                return TEXT;
            }

            @Override
            public void writeTo(BufferedSink sink) throws IOException {
                sink.writeUtf8("one ").flush();
                sink.writeUtf8("two");
            }
        }).build()).execute());
    }

    static Object okForm() throws IOException {
        RequestBody form = new MultipartBody.Builder("part").setType(MultipartBody.FORM).addFormDataPart("id", "7").build();
        return seen(CLIENT.newCall(to(url("/echo")).post(form).build()).execute());
    }

    static Object okGzip() throws IOException {
        return seen(CLIENT.newCall(to(url("/gzip")).build()).execute());
    }

    static Object okRedirect() throws IOException {
        Response response = CLIENT.newCall(to(url("/moved")).build()).execute();
        return new Object[] {response.priorResponse().code(), seen(response)};
    }

    static Object okNotFound() throws IOException {
        return seen(CLIENT.newCall(to(url("/nowhere")).build()).execute());
    }

    static Object okHead() throws IOException {
        return seen(CLIENT.newCall(to(url("/json")).head().build()).execute());
    }

    static Object okRefused() throws IOException {
        return CLIENT.newCall(to(Cases.NOBODY + "?case=okRefused").build()).execute();
    }

    static Object okClosedByTheServer() throws IOException {
        return CLIENT.newCall(to(url("/boom")).build()).execute();
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object okGivenUp() throws IOException {
        try (Response response = CLIENT.newCall(to(url("/slow?times=600")).build()).execute(); InputStream in = response.body().byteStream()) {
            return in.read();
        }
    }

    static Object okPassword() throws IOException {
        OkHttpClient client = CLIENT.newBuilder().authenticator((route, response) -> response.request().newBuilder().header("Authorization", okhttp3.Credentials.basic("app", "secret")).build()).build();
        return seen(client.newCall(to(url("/private")).build()).execute());
    }

    static Object okJustEnough() throws IOException {
        return Cases.justEnough(CLIENT.newCall(to(url("/json")).build()).execute().body().byteStream());
    }

    static Object okTooSlow() throws IOException {
        OkHttpClient client = CLIENT.newBuilder().readTimeout(50, TimeUnit.MILLISECONDS).build();
        return seen(client.newCall(to(url("/slow?times=600")).build()).execute());
    }

    static Object okCancelled() throws Exception {
        CompletableFuture<Object> result = new CompletableFuture<>();
        Call call = CLIENT.newCall(to(url("/slow?times=600")).build());
        call.enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException error) {
                result.complete(Cases.error(error));
            }

            @Override
            public void onResponse(Call call, Response response) {
                call.cancel();
                result.complete(Cases.resultOf(() -> response.body().string()));
            }
        });
        return result.get();
    }

    /** More than is kept of a body. */
    static Object okBig() throws IOException {
        try (Response response = CLIENT.newCall(to(url("/big?kb=300")).build()).execute()) {
            return response.body().bytes().length;
        }
    }

    /** They change what goes out, or answer in place of the server. */
    static Object okInterceptors() throws IOException {
        OkHttpClient client = CLIENT.newBuilder()
            .addInterceptor(chain -> chain.request().url().encodedPath().equals("/own") ? chain.proceed(chain.request().newBuilder().url(url("/json", "okInterceptors")).build()) : chain.proceed(chain.request()))
            .addNetworkInterceptor(chain -> chain.proceed(chain.request().newBuilder().header("X-Token", "from the interceptor").build()))
            .build();
        return seen(client.newCall(to("http://nowhere.invalid/own").build()).execute());
    }

    static Object okWebSocket() throws Exception {
        CompletableFuture<Object> result = new CompletableFuture<>();
        CLIENT.newWebSocket(to(Talker.url("/socket?case=okWebSocket")).build(), new WebSocketListener() {
            @Override
            public void onFailure(WebSocket socket, Throwable error, Response response) {
                result.complete(new Object[] {error, response == null ? null : response.code()});
            }

            @Override
            public void onMessage(WebSocket socket, String text) {
                result.complete(text);
                socket.close(1000, null);
            }

            @Override
            public void onOpen(WebSocket socket, Response response) {
                socket.send("hello");
            }
        });
        return result.get();
    }
}
