package shop;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.concurrent.Executors;

/** The server that the JDK has. */
final class HttpServers extends Site {
    @Override
    String[] own() {
        return new String[] {"Echo", "Fails", "Later", "Streamed"};
    }

    @Override
    int start() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", HttpServers::handle);
        server.setExecutor(Executors.newFixedThreadPool(2));
        server.start();
        return server.getAddress().getPort();
    }

    private static void handle(HttpExchange exchange) throws IOException {
        String what = exchange.getRequestURI().getPath().substring(1), name = exchange.getRequestHeaders().getFirst("X-Case");
        try {
            exchange.getResponseHeaders().add("X-Server", "one");
            if (what.equals("Later")) {
                new Thread(() -> {
                    try {
                        Thread.sleep(20);
                        answer(exchange, Work.of("Pool", name));
                    } catch (Exception error) {
                        error.printStackTrace();
                    }
                }).start();
            } else if (what.equals("Fails")) {
                Work.of("Here", name);
                throw new IllegalStateException("oops");
            } else if (what.equals("Streamed")) {
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write("one ".getBytes("UTF-8"));
                exchange.getResponseBody().write(Work.of("Here", name).getBytes("UTF-8"));
                exchange.close();
            } else {
                answer(exchange, what.equals("Echo") ? new java.io.DataInputStream(exchange.getRequestBody()).readLine() + Work.of("Here", name) : Work.of(what, name));
            }
        } catch (RuntimeException | IOException error) {
            throw error;
        } catch (Exception error) {
            throw new IOException(error);
        }
    }

    private static void answer(HttpExchange exchange, String text) throws IOException {
        byte[] body = text.getBytes("UTF-8");
        exchange.sendResponseHeaders(200, body.length);
        exchange.getResponseBody().write(body);
        exchange.close();
    }
}
