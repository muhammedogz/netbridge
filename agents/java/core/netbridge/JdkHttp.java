package netbridge;

import java.lang.reflect.Method;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.SocketAddress;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.function.BiConsumer;

/**
 * java.net.http, the client that the JDK has since Java 11. What the app sends can become several requests, one after the
 * other. An `Exchange` is one of them. They all know the BodyHandler of the app, and with it the one that stands in for it.
 */
final class JdkHttp {
    private static final String OWN = "jdk.internal.net.http.";

    /** By the request that goes out, and by what reads its response. */
    private static final Attached<Call> CALLS = new Attached<Call>() {
        @Override
        void dropped(Call call) {
            // The app got a stream, and never read it to its end.
            if (call.isAnswered()) call.end(true, null, null);
        }
    };

    private JdkHttp() {
    }

    static void addTo(Weaver weaver) {
        String own = OWN.replace('.', '/'), buffer = "(Ljava/nio/ByteBuffer;)";
        weaver.add(own + "HttpClientImpl", "sendAsync", "Ljava/util/concurrent/Executor;)", SEND)
            .add(own + "Exchange", "responseAsync", "()", EXCHANGE)
            .add(own + "MultiExchange", "cancel", "(Z)", CANCELLED)
            .add(own + "Http1Request", "headers", "()", HEAD)
            .add(own + "Stream", "headerFrame", "", HEAD_OF_HTTP2)
            .add(own + "Http1Request$FixedContentSubscriber", "onNext", buffer, SENT)
            .add(own + "Http1Request$StreamSubscriber", "onNext", buffer, SENT)
            .add(own + "Stream$RequestSubscriber", "onNext", buffer, SENT)
            .add(own + "Http3ExchangeImpl$RequestSubscriber", "onNext", buffer, SENT);
    }

    /** The app's BodyHandler, with all there is to know about what it has sent. */
    private static final class Sending extends StandIn {
        final List<Message> stack = Lines.ofApp();
        final Call parent = Context.inbound();
        final Rule rule;
        /** The request that is under way, and its call. */
        Object request;
        Call call;

        Sending(Object handler, Rule rule) {
            super(handler);
            this.rule = rule;
        }

        Call start(Object request) throws Exception {
            Headers headers = new Headers().add(mapOf(Its.call(request, "headers")));
            Message more = new Message().add("stack", stack);
            if (rule != null) more.add("mocked", rule.id).add("mockAction", rule.action);
            this.request = request;
            return call = new Call((String) Its.call(request, "method"), withoutFragment((URI) Its.call(request, "uri")), headers, parent, more);
        }

        /** Is asked for a BodySubscriber once there are a status and headers. `args` has these. */
        @Override
        Object called(Method method, Object[] args) throws Throwable {
            Object subscriber = pass(method, args);
            if (!method.getName().equals("apply") || subscriber == null || call == null) return subscriber;
            try {
                respond(call, args[0]);
                Class<?> type = method.getReturnType();
                Object watched = new Receiving(subscriber, call).as(Its.isA(subscriber, OWN + "ResponseSubscribers$TrustedSubscriber")
                    ? new Class<?>[] {Class.forName(OWN + "ResponseSubscribers$TrustedSubscriber", false, subscriber.getClass().getClassLoader()), type} : new Class<?>[] {type});
                CALLS.put(watched, call);
                return watched;
            } catch (Exception error) {
                Quiet.trouble(error);
                return subscriber;
            }
        }
    }

    /** The app's BodySubscriber, which gets the body piece by piece. */
    private static final class Receiving extends StandIn {
        private final Call call;

        Receiving(Object subscriber, Call call) {
            super(subscriber);
            this.call = call;
        }

        @Override
        Object called(Method method, Object[] args) throws Throwable {
            switch (method.getName()) {
                case "onSubscribe":
                    args[0] = new StandIn(args[0]) {
                        @Override
                        Object called(Method method, Object[] args) throws Throwable {
                            if (method.getName().equals("cancel")) call.end(true, null, null);
                            return pass(method, args);
                        }
                    }.as(method.getParameterTypes()[0]);
                    break;
                case "onNext":
                    for (Object buffer : (List<?>) args[0]) {
                        byte[] data = bytesIn((ByteBuffer) buffer);
                        call.responseBody(data, 0, data.length, null);
                    }
                    break;
                case "onError":
                    call.fail((Throwable) args[0]);
                    break;
                case "onComplete":
                    call.end();
                    break;
                default:
            }
            return pass(method, args);
        }
    }

    private static byte[] bytesIn(ByteBuffer buffer) {
        byte[] data = new byte[buffer.remaining()];
        buffer.duplicate().get(data);
        return data;
    }

    private static String withoutFragment(URI uri) {
        String url = uri.toString();
        int mark = url.indexOf('#');
        return mark < 0 ? url : url.substring(0, mark);
    }

    @SuppressWarnings("unchecked")
    private static Map<String, List<String>> mapOf(Object headers) throws Exception {
        return (Map<String, List<String>>) Its.call(headers, "map");
    }

    /** `response` has a status, headers and a version: there are two classes for that. */
    private static void respond(Call call, Object response) throws Exception {
        synchronized (call) {
            if (call.isAnswered()) return;
            boolean isHttp2 = Its.call(response, "version").toString().equals("HTTP_2");
            call.response((Integer) Its.call(response, "statusCode"), "", new Headers().add(mapOf(Its.call(response, "headers"))), isHttp2);
        }
    }

    private static Throwable reasonOf(Throwable error) {
        return error instanceof CompletionException && error.getCause() != null ? error.getCause() : error;
    }

    /** `sendAsync(request, handler, pushes, executor)`, which `send(request, handler)` goes through too. */
    private static final Hook SEND = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Object request = args[0];
            if (request == null || args[1] == null) return null;
            URI uri = (URI) Its.call(request, "uri");
            if (Link.isOwn(uri.getHost(), uri.getPort())) return null;
            Rule rule = Rule.of((String) Its.call(request, "method"), withoutFragment(uri));
            // What follows after the handshake of a WebSocket can't come from a rule.
            boolean isSocket = Its.has(request, "isWebSocket", 0) && (Boolean) Its.call(request, "isWebSocket");
            Sending sending = new Sending(args[1], rule != null && rule.isDiverted() && isSocket ? null : rule);
            args[1] = sending.as(Class.forName("java.net.http.HttpResponse$BodyHandler", false, self.getClass().getClassLoader()));
            if (sending.rule == null || !sending.rule.isDiverted()) return sending;
            sending.start(request);
            if (sending.rule.action.equals("fail")) return new Result(refusedBy(sending));
            return new Result(mocked(self, sending, args));
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            return state == null ? result : watched((Sending) state, (CompletableFuture<?>) result);
        }
    };

    private static CompletableFuture<?> refusedBy(Sending sending) {
        Throwable refused = new Hook.Thrown(sending.rule.refused()).getCause();
        CompletableFuture<Object> never = new CompletableFuture<Object>();
        never.completeExceptionally(refused);
        sending.call.fail(refused);
        // The app gets the error inside of another one, as it does from a CompletableFuture that depends on others.
        return never.whenComplete(new BiConsumer<Object, Throwable>() {
            @Override
            public void accept(Object response, Throwable error) {
            }
        });
    }

    /** If it fails, the call has failed too. Errors after which the client tries once more aren't seen here. */
    private static <T> CompletableFuture<T> watched(final Sending sending, CompletableFuture<T> result) {
        BiConsumer<T, Throwable> tell = new BiConsumer<T, Throwable>() {
            @Override
            public void accept(T response, Throwable error) {
                if (error != null && sending.call != null) sending.call.fail(reasonOf(error));
            }
        };
        if (!result.isDone()) return result.whenComplete(tell);
        result.whenComplete(tell);
        return result;
    }

    /** Of a MultiExchange, which has all that comes of one request of the app. */
    private static Sending sendingOf(Object multi) throws Exception {
        StandIn handler = StandIn.in(Its.get(multi, "responseHandler"));
        return handler instanceof Sending ? (Sending) handler : null;
    }

    /** The app has cancelled what it got from sendAsync(). What the client makes of that differs each time. */
    private static final Hook CANCELLED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Sending sending = sendingOf(self);
            if (sending != null && sending.call != null && (Boolean) args[0]) sending.call.fail("CancellationException: the app has cancelled it", null);
            return null;
        }
    };

    /** One request and its response. For a redirect, a password or a second try there is another one. */
    private static final Hook EXCHANGE = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Sending sending = sendingOf(Its.get(self, "multi"));
            if (sending == null) return null;
            Object request = Its.get(self, "request");
            boolean isAnswered = sending.call != null && sending.call.isAnswered();
            if (sending.rule != null && sending.rule.isDiverted()) {
                CALLS.put(request, sending.call);
                return sending.call;
            }
            // The client starts over with the same request if the server has closed a connection that was used before.
            if (sending.request == request && !isAnswered) return sending.call;
            if (isAnswered) sending.call.end();
            CALLS.put(request, sending.start(request));
            return sending.call;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            if (state == null) return result;
            final Call call = (Call) state;
            CompletableFuture<?> response = (CompletableFuture<?>) result;
            Sending sending = sendingOf(Its.get(self, "multi"));
            if (sending.rule != null && sending.rule.delay > 0) response = held(sending, response);
            response.whenComplete(new BiConsumer<Object, Throwable>() {
                @Override
                public void accept(Object response, Throwable error) {
                    try {
                        if (response == null) return;
                        respond(call, response);
                        // From here on it is a WebSocket.
                        if (Its.call(response, "statusCode").equals(101)) call.end();
                    } catch (Exception trouble) {
                        Quiet.trouble(trouble);
                    }
                }
            });
            return response;
        }
    };

    private static CompletableFuture<?> held(Sending sending, CompletableFuture<?> response) throws Exception {
        final ClassLoader loader = sending.real.getClass().getClassLoader();
        Optional<?> timeout = (Optional<?>) Its.call(sending.request, "timeout");
        long limit = timeout.isPresent() ? Math.max(1, (Long) Its.call(timeout.get(), "toMillis")) : 0;
        Method hold = Its.method(Class.forName("netbridge.Later"), "hold", 4);
        final Class<?> late = Class.forName("java.net.http.HttpTimeoutException", false, sending.request.getClass().getClassLoader());
        return (CompletableFuture<?>) Its.invoke(hold, null, response, sending.rule.delay, limit, new java.util.function.Supplier<Throwable>() {
            @Override
            public Throwable get() {
                try {
                    return (Throwable) late.getConstructor(String.class).newInstance("request timed out");
                } catch (ReflectiveOperationException impossible) {
                    return new java.io.IOException("request timed out");
                }
            }
        });
    }

    private static final class NoProxy extends ProxySelector {
        @Override
        public List<Proxy> select(URI uri) {
            return Collections.singletonList(Proxy.NO_PROXY);
        }

        @Override
        public void connectFailed(URI uri, SocketAddress address, java.io.IOException error) {
        }
    }

    /** A client for what the collector answers. The app's may have a proxy, or keep cookies by the host they are from. */
    private static Object client;

    private static synchronized Object ownClient(Class<?> of) throws Exception {
        if (client != null) return client;
        Class<?> type = Class.forName("java.net.http.HttpClient", false, of.getClassLoader());
        Object builder = type.getMethod("newBuilder").invoke(null);
        Its.call(builder, "proxy", new NoProxy());
        Its.call(builder, "version", constant(type, "java.net.http.HttpClient$Version", "HTTP_1_1"));
        return client = Its.call(builder, "build");
    }

    private static Object constant(Class<?> near, String type, String name) throws Exception {
        return Class.forName(type, false, near.getClassLoader()).getField(name).get(null);
    }

    /** The same request, but to the collector. What the app gets of the response has the address that it has asked for. */
    private static CompletableFuture<?> mocked(Object self, final Sending sending, Object[] args) throws Exception {
        final Object request = args[0];
        final Class<?> response = Class.forName("java.net.http.HttpResponse", false, self.getClass().getClassLoader());
        Class<?> requests = Class.forName("java.net.http.HttpRequest", false, self.getClass().getClassLoader());
        Object builder = requests.getMethod("newBuilder", URI.class).invoke(null, new URI(sending.rule.url()));
        for (Map.Entry<String, List<String>> header : mapOf(Its.call(request, "headers")).entrySet()) {
            for (String value : header.getValue()) Its.call(builder, "header", header.getKey(), value);
        }
        Object body = ((Optional<?>) Its.call(request, "bodyPublisher")).orElse(null);
        if (body == null) body = Class.forName("java.net.http.HttpRequest$BodyPublishers", false, self.getClass().getClassLoader()).getMethod("noBody").invoke(null);
        Its.call(builder, "method", Its.call(request, "method"), body);
        Object timeout = ((Optional<?>) Its.call(request, "timeout")).orElse(null);
        if (timeout != null) Its.call(builder, "timeout", timeout);
        Object own = ownClient(response);
        CompletableFuture<?> answer = (CompletableFuture<?>) Its.call(own, "sendAsync", Its.call(builder, "build"), args[1], args[2], args[3]);
        return watched(sending, answer.thenApply(new java.util.function.Function<Object, Object>() {
            @Override
            public Object apply(Object real) {
                return new StandIn(real) {
                    @Override
                    Object called(Method method, Object[] args) throws Throwable {
                        if (method.getName().equals("request")) return request;
                        return method.getName().equals("uri") ? Its.call(request, "uri") : pass(method, args);
                    }
                }.as(response);
            }
        }));
    }

    /** All that a request begins with, as it goes out. */
    private static final Hook HEAD = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Object request = Its.get(self, "request");
            Call call = CALLS.get(request);
            // For a rule it is one that goes to the collector.
            if (call == null || isDiverted(request)) return result;
            StringBuilder text = new StringBuilder();
            for (Object buffer : (List<?>) result) text.append(new String(bytesIn((ByteBuffer) buffer), StandardCharsets.ISO_8859_1));
            Headers headers = new Headers();
            String[] lines = text.toString().split("\r\n");
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) headers.add(lines[i].substring(0, colon), lines[i].substring(colon + 1).trim());
            }
            call.request(headers);
            return result;
        }
    };

    private static boolean isDiverted(Object request) throws Exception {
        URI uri = (URI) Its.call(request, "uri");
        return Link.isOwn(uri.getHost(), uri.getPort());
    }

    /** The same for HTTP/2, where the client's own headers and those of the app are apart. */
    private static final Hook HEAD_OF_HTTP2 = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            Call call = CALLS.get(Its.get(self, "request"));
            if (call != null) call.request(new Headers().add(mapOf(Its.call(result, "getSystemHeaders"))).add(mapOf(Its.call(result, "getUserHeaders"))));
            return result;
        }
    };

    /** The part of the client that gets the body of a request from the app. */
    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            Call call = CALLS.get(Its.get(Its.get(self, "this$0"), "request"));
            if (call == null || args[0] == null) return null;
            byte[] data = bytesIn((ByteBuffer) args[0]);
            call.requestBody(data, 0, data.length, null);
            return null;
        }
    };
}
