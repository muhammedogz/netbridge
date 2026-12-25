package shop;

import java.time.Duration;
import java.util.EnumMap;
import java.util.Map;
import org.springframework.http.server.reactive.HttpHandler;
import org.springframework.http.server.reactive.ReactorHttpHandlerAdapter;
import org.springframework.web.reactive.function.client.WebClient;
import org.springframework.web.reactive.function.server.RequestPredicates;
import org.springframework.web.reactive.function.server.RouterFunctions;
import org.springframework.web.reactive.function.server.ServerRequest;
import org.springframework.web.reactive.function.server.ServerResponse;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;
import reactor.netty.http.HttpProtocol;
import reactor.netty.http.server.HttpServer;

/** A reactive app on Netty, which has a few threads for all requests. */
final class OnNetty extends Site {
    private static final WebClient CLIENT = WebClients.CLIENT;
    /** Those that other cases ask for. */
    private static final Map<HttpProtocol, Integer> PORTS = new EnumMap<>(HttpProtocol.class);

    @Override
    String[] own() {
        return new String[] {"Echo", "Fails", "Client", "Chained", "Side", "Elastic", "Delayed", "Several", "Refused", "Late"};
    }

    @Override
    int start() {
        return start(HttpProtocol.HTTP11);
    }

    static synchronized int port(HttpProtocol protocol) {
        return PORTS.computeIfAbsent(protocol, OnNetty::start);
    }

    private static int start(HttpProtocol protocol) {
        HttpHandler handler = RouterFunctions.toHttpHandler(RouterFunctions.route(RequestPredicates.all(), OnNetty::handle));
        return HttpServer.create().protocol(protocol).host("127.0.0.1").port(0).handle(new ReactorHttpHandlerAdapter(handler)).bindNow().port();
    }

    private static Mono<String> call(String name) {
        return CLIENT.get().uri(Cases.url("/terse", "in-" + name)).retrieve().bodyToMono(String.class);
    }

    private static Mono<String> blocking(String what, String name) {
        return Mono.fromCallable(() -> Work.of(what, name));
    }

    private static Mono<ServerResponse> handle(ServerRequest request) {
        String what = request.path().substring(1), name = request.headers().firstHeader("X-Case");
        switch (what) {
            case "Echo":
                return answer(request.bodyToMono(String.class).flatMap(body -> blocking("Here", name).map(text -> body + text)));
            case "Fails":
                return blocking("Here", name).then(Mono.error(new IllegalStateException("oops")));
            case "Client":
                return answer(call(name));
            case "Chained":
                return answer(call(name).flatMap(a -> call(name).map(b -> a + b)));
            case "Side":
                // Nobody waits for it.
                return answer(Mono.fromCallable(() -> {
                    call(name).subscribe();
                    return "later";
                }).delayElement(Duration.ofMillis(200)));
            case "Elastic":
                return answer(call(name).publishOn(Schedulers.boundedElastic()).flatMap(a -> blocking("Here", name).map(b -> a + b)));
            case "Delayed":
                return answer(Mono.delay(Duration.ofMillis(5)).flatMap(i -> call(name)).delayElement(Duration.ofMillis(5)).flatMap(a -> blocking("Pool", name).map(b -> a + b)));
            case "Several":
                return answer(Flux.range(0, 4).flatMap(i -> call(name)).reduce("", String::concat));
            case "Refused":
                return answer(CLIENT.get().uri(Cases.NOBODY.replace(":9/", ":19/") + "?case=in-" + name).retrieve().bodyToMono(String.class).onErrorResume(error -> call(name)));
            case "Late":
                return answer(CLIENT.get().uri(Cases.url("/slow?times=600", "in-" + name)).retrieve().bodyToMono(String.class).timeout(Duration.ofMillis(300)).onErrorResume(error -> call(name)));
            case "None":
                return ServerResponse.noContent().header("X-Server", "one").build();
            default:
                return answer(blocking(what, name));
        }
    }

    private static Mono<ServerResponse> answer(Mono<String> body) {
        return body.flatMap(text -> ServerResponse.status(201).header("X-Server", "one").bodyValue(text));
    }
}
