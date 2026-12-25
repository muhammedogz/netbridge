package shop;

import static shop.VertxClients.CLIENT;
import static shop.VertxClients.VERTX;
import static shop.VertxClients.to;

import io.vertx.core.Future;
import io.vertx.core.Promise;
import io.vertx.core.http.HttpClientRequest;
import io.vertx.core.http.HttpClientResponse;
import io.vertx.core.http.HttpServerOptions;
import io.vertx.core.http.HttpServerRequest;
import io.vertx.core.net.PfxOptions;

/** A server of Vert.x, with a few threads for all requests. */
final class OnVertx extends Site {
    private static final Integer[] PORTS = new Integer[2];
    /** Of a server that doesn't answer. */
    private static String silent;

    @Override
    String[] own() {
        return new String[] {"Echo", "Fails", "Client", "Chained", "Side", "Blocking", "Delayed", "Several", "Refused", "Late", "Bus"};
    }

    @Override
    int start() throws Exception {
        silent = Talker.url("/silent");
        return port(false);
    }

    /** It takes HTTP/2 too. */
    static synchronized int port(boolean isSecure) throws Exception {
        int at = isSecure ? 1 : 0;
        if (PORTS[at] == null) {
            HttpServerOptions options = new HttpServerOptions().setHost("127.0.0.1").setPort(0);
            if (isSecure) options.setSsl(true).setUseAlpn(true).setKeyCertOptions(new PfxOptions().setPath(System.getProperty("shop.keys")).setPassword("netbridge"));
            else VERTX.eventBus().consumer("work", message -> call((String) message.body()).onSuccess(message::reply).onFailure(error -> message.fail(1, error.getMessage())));
            PORTS[at] = VertxClients.wait(VERTX.createHttpServer(options).requestHandler(OnVertx::handle).listen()).actualPort();
        }
        return PORTS[at];
    }

    private static Future<String> call(String name) {
        return CLIENT.request(to("GET", Cases.url("/terse", "in-" + name))).compose(request -> request.send().compose(HttpClientResponse::body)).map(Object::toString);
    }

    private static Future<String> blocking(String what, String name) {
        return VERTX.executeBlocking(() -> Work.of(what, name), false);
    }

    private static Future<String> later(String text) {
        Promise<String> promise = Promise.promise();
        VERTX.setTimer(5, id -> promise.complete(text));
        return promise.future();
    }

    private static void handle(HttpServerRequest request) {
        String what = request.path().substring(1), name = request.getHeader("X-Case");
        switch (what) {
            case "Echo":
                answer(request, request.body().compose(body -> blocking("Here", name).map(text -> body + text)));
                return;
            case "Fails":
                blocking("Here", name).onSuccess(text -> request.response().setStatusCode(500).end());
                return;
            case "Client":
                answer(request, call(name));
                return;
            case "Chained":
                answer(request, call(name).compose(a -> call(name).map(b -> a + b)));
                return;
            case "Side":
                // Nobody waits for it.
                call(name);
                answer(request, later("later"));
                return;
            case "Blocking":
                answer(request, call(name).compose(a -> blocking("Pool", name).map(b -> a + b)));
                return;
            case "Delayed":
                answer(request, later("").compose(a -> call(name)).compose(a -> later(a)).compose(a -> blocking("Here", name).map(b -> a + b)));
                return;
            case "Several":
                Future<String> all = Future.succeededFuture("");
                for (int i = 0; i < 4; i++) {
                    Future<String> one = call(name);
                    all = all.compose(before -> one.map(text -> before + text));
                }
                answer(request, all);
                return;
            case "Refused":
                answer(request, CLIENT.request(to("GET", Cases.NOBODY + "?case=in-" + name)).map(asked -> "").recover(error -> call(name)));
                return;
            case "Late":
                answer(request, CLIENT.request(to("GET", silent + "?case=in-" + name).setTimeout(300)).compose(HttpClientRequest::send).map(response -> "").recover(error -> call(name)));
                return;
            case "Bus":
                answer(request, VERTX.eventBus().<String>request("work", name).map(message -> message.body()));
                return;
            case "None":
                request.response().putHeader("X-Server", "one").setStatusCode(204).end();
                return;
            case "Reset":
                request.response().reset(2);
                return;
            case "Silent":
                return;
            default:
                answer(request, blocking(what, name));
        }
    }

    private static void answer(HttpServerRequest request, Future<String> body) {
        body.onSuccess(text -> request.response().putHeader("X-Server", "one").setStatusCode(201).end(text)).onFailure(error -> request.response().setStatusCode(500).end());
    }
}
