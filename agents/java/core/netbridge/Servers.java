package netbridge;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.net.URI;
import java.util.Collection;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Requests that the app's own server gets: those of servlets, in Tomcat, Jetty, Undertow and others, and of the server
 * that the JDK has. The app handles one with it as the context, so that the collector can tell which calls it made for it.
 */
final class Servers {
    /** By the request of the server, which can come back to it after a while. */
    private static final Attached<Call> REQUESTS = new Attached<Call>();
    /** Set while a thread handles a request. A hook further inside sees the same one again. */
    private static final ThreadLocal<Boolean> IS_INSIDE = new ThreadLocal<Boolean>();
    /** The ports that the collector knows of. */
    private static final Set<Integer> PORTS = Collections.newSetFromMap(new ConcurrentHashMap<Integer, Boolean>());

    private Servers() {
    }

    static void addTo(Weaver weaver) {
        // From where the server begins with it, and so with all filters.
        weaver.add("org/apache/catalina/core/StandardHostValve", "invoke", "", new Servlet(0));
        for (String jetty : new String[] {"", "ee8/", "ee9/"}) weaver.add("org/eclipse/jetty/" + jetty + "servlet/ServletHandler", "doScope", "", new Servlet(2));
        for (String jetty : new String[] {"ee10", "ee11"}) weaver.add("org/eclipse/jetty/" + jetty + "/servlet/ServletHandler$MappedServlet", "handle", "", new Servlet(2));
        weaver.add("io/undertow/servlet/handlers/ServletInitialHandler", "handleFirstRequest", "", new Servlet(-1))
            // Of any other server that has servlets.
            .add("javax/servlet/http/HttpServlet", "service", "(Ljavax/servlet/ServletRequest;", new Servlet(0))
            .add("jakarta/servlet/http/HttpServlet", "service", "(Ljakarta/servlet/ServletRequest;", new Servlet(0))
            .add("com/sun/net/httpserver/Filter$Chain", "doFilter", "", EXCHANGE)
            .add("sun/net/httpserver/HttpExchangeImpl", "close", "()", EXCHANGE_CLOSED)
            .add("sun/net/httpserver/HttpsExchangeImpl", "close", "()", EXCHANGE_CLOSED);

        weaver.add("org/apache/catalina/connector/Connector", "startInternal", "", LISTENS)
            .add("org/eclipse/jetty/server/ServerConnector", "open", "()", LISTENS)
            .add("io/undertow/Undertow", "start", "()", LISTENS)
            .add("sun/net/httpserver/ServerImpl", "start", "()", LISTENS);
    }

    /** The collector wants to know of them. */
    static void listens(int port) {
        if (port > 0 && PORTS.add(port)) Link.send(new Message().add("kind", "listen").add("pid", Call.PID).add("port", port));
    }

    /** The method starts a server. */
    private static final Hook LISTENS = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            if (Its.has(self, "getListenerInfo", 0)) {
                for (Object listener : (Collection<?>) Its.call(self, "getListenerInfo")) {
                    Object address = Its.call(listener, "getAddress");
                    if (address instanceof InetSocketAddress) listens(((InetSocketAddress) address).getPort());
                }
            } else {
                listens(Its.has(self, "getLocalPort", 0) ? (Integer) Its.call(self, "getLocalPort") : ((InetSocketAddress) Its.call(self, "getAddress")).getPort());
            }
            return result;
        }
    };

    /** What a thread does for a request, from here on until it leaves. */
    private static final class Visit {
        final Call call, before;
        final Object request, response;

        Visit(Call call, Object request, Object response) {
            this.call = call;
            this.request = request;
            this.response = response;
            before = Context.enter(call);
            IS_INSIDE.set(true);
        }

        void leave() {
            IS_INSIDE.remove();
            Context.enter(before);
        }
    }

    static Call begin(String method, String url, Headers headers, boolean isHttp2) {
        return new Call(method, url, headers, null, new Message().add("source", "inbound").add("http2", isHttp2));
    }

    /** A method that has a request and its response among the arguments. */
    private static final class Servlet extends Hook {
        /** Where the request is. The response comes after it. */
        private final int at;

        Servlet(int at) {
            this.at = at;
        }

        @Override
        Object before(Object self, Object[] args) throws Throwable {
            if (IS_INSIDE.get() != null) return null;
            Object request = at < 0 ? Its.call(args[1], "getServletRequest") : args[at], response = at < 0 ? Its.call(args[1], "getServletResponse") : args[at + 1];
            if (!Its.has(request, "getRequestURL", 0)) return null;
            Call call = REQUESTS.get(request);
            if (call == null || call.isOver()) REQUESTS.put(request, call = begin(request));
            return new Visit(call, request, response);
        }

        private static Call begin(Object request) throws Exception {
            listens((Integer) Its.call(request, "getLocalPort"));
            Headers headers = new Headers();
            for (Object name : Collections.list((Enumeration<?>) Its.call(request, "getHeaderNames"))) {
                for (Object value : Collections.list((Enumeration<?>) Its.call(request, "getHeaders", name))) headers.add((String) name, value);
            }
            Object query = Its.call(request, "getQueryString");
            return Servers.begin((String) Its.call(request, "getMethod"), Its.call(request, "getRequestURL") + (query == null ? "" : "?" + query), headers, "HTTP/2.0".equals(Its.call(request, "getProtocol")));
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            if (state == null) return result;
            Visit visit = (Visit) state;
            visit.leave();
            if (!(Its.has(visit.request, "isAsyncStarted", 0) && (Boolean) Its.call(visit.request, "isAsyncStarted") && waitFor(visit))) end(visit);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state == null) return;
            ((Visit) state).leave();
            ((Visit) state).call.fail(error);
        }

        private static void end(Visit visit) throws Exception {
            Object response = visit.response;
            Headers headers = new Headers();
            if (Its.has(response, "getHeaderNames", 0)) {
                for (Object name : (Collection<?>) Its.call(response, "getHeaderNames")) {
                    for (Object value : (Collection<?>) Its.call(response, "getHeaders", name)) headers.add((String) name, value);
                }
            }
            // Servlets before 3.0 have no way to ask for it.
            visit.call.response(Its.has(response, "getStatus", 0) ? (Integer) Its.call(response, "getStatus") : 200, "", headers, false);
            visit.call.end();
        }

        /**
         * The app answers later, from another thread. False if it has done so in this moment: then there is nothing to
         * wait for, and a server like Undertow doesn't let anybody ask or listen anymore.
         */
        private static boolean waitFor(final Visit visit) throws Exception {
            final Object context;
            try {
                context = Its.call(visit.request, "getAsyncContext");
            } catch (IllegalStateException over) {
                return false;
            }
            Class<?> type = Its.method(visit.request.getClass(), "getAsyncContext", 0).getReturnType();
            while (!type.isInterface()) type = type.getInterfaces()[0];
            Class<?> listeners = Class.forName(type.getName().replace("AsyncContext", "AsyncListener"), false, type.getClassLoader());
            Object listener = Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {listeners}, new InvocationHandler() {
                @Override
                public Object invoke(Object self, Method method, Object[] args) {
                    String name = method.getName();
                    if (name.equals("equals")) return self == args[0];
                    if (name.equals("hashCode")) return System.identityHashCode(self);
                    if (name.equals("toString")) return "netbridge";
                    try {
                        if (name.equals("onComplete")) end(visit);
                        // It waits once more, and has forgotten who was listening.
                        else if (name.equals("onStartAsync")) Its.call(Its.call(args[0], "getAsyncContext"), "addListener", self);
                    } catch (Throwable error) {
                        Quiet.trouble(error);
                    }
                    return null;
                }
            });
            try {
                Its.call(context, "addListener", listener);
            } catch (IllegalStateException over) {
                return false;
            }
            return true;
        }
    }

    @SuppressWarnings("unchecked")
    private static Headers headersIn(Object headers) {
        return new Headers().add((Map<String, List<String>>) headers);
    }

    /** `doFilter(exchange)`, which goes on to the next filter and at last to the app. */
    private static final Hook EXCHANGE = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            if (IS_INSIDE.get() != null) return null;
            Object exchange = args[0];
            listens(((InetSocketAddress) Its.call(exchange, "getLocalAddress")).getPort());
            Headers headers = headersIn(Its.call(exchange, "getRequestHeaders"));
            String host = headers.get("host");
            if (host == null) host = "localhost:" + ((InetSocketAddress) Its.call(exchange, "getLocalAddress")).getPort();
            String scheme = Its.has(exchange, "getSSLSession", 0) ? "https" : "http";
            Call call = begin((String) Its.call(exchange, "getRequestMethod"), scheme + "://" + host + (URI) Its.call(exchange, "getRequestURI"), headers, false);
            REQUESTS.put(exchange, call);
            return new Visit(call, exchange, exchange);
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
            if (state == null) return result;
            ((Visit) state).leave();
            // The app can still answer later, from another thread.
            if (!Its.call(args[0], "getResponseCode").equals(-1)) end(args[0]);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state == null) return;
            ((Visit) state).leave();
            ((Visit) state).call.fail(error);
        }
    };

    private static void end(Object exchange) throws Exception {
        Call call = REQUESTS.remove(exchange);
        if (call == null) return;
        int status = (Integer) Its.call(exchange, "getResponseCode");
        if (status >= 0) call.response(status, "", headersIn(Its.call(exchange, "getResponseHeaders")), false);
        call.end();
    }

    private static final Hook EXCHANGE_CLOSED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Throwable {
            if (IS_INSIDE.get() == null) end(self);
            return null;
        }
    };
}
