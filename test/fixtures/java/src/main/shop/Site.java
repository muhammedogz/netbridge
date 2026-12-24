package shop;

import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Map;
import java.util.TreeSet;

/** A server of the app in this process, and the cases that go through it. */
abstract class Site {
    private String url;

    /** Starts it and returns its port. */
    abstract int start() throws Exception;

    /** What it does besides `Work`. */
    String[] own() {
        return new String[0];
    }

    void addTo(Map<String, Cases.Case> all, String server) {
        for (String what : Work.ALL) all.put(server + what, () -> ask(what, server + what));
        for (String what : own()) all.put(server + what, () -> ask(what, server + what));
    }

    private Object ask(String what, String name) throws Exception {
        if (url == null) url = "http://127.0.0.1:" + start();
        // Threads that a pool makes in this one are there for the others.
        HttpURLConnection connection = (HttpURLConnection) new URL(url + "/" + what + "?case=" + name).openConnection();
        connection.setRequestProperty("X-Case", name);
        if (what.equals("Echo")) {
            connection.setDoOutput(true);
            connection.getOutputStream().write("hello".getBytes("UTF-8"));
        }
        int status = connection.getResponseCode();
        // Pages for errors have the version of the server and a stack in them.
        String body = status < 500 ? Work.read(connection) : "";
        TreeSet<String> names = new TreeSet<>();
        for (String header : connection.getHeaderFields().keySet()) if (header != null) names.add(header.toLowerCase());
        return new Object[] {status, connection.getResponseMessage(), body, names};
    }
}
