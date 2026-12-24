package netbridge;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;

/** What the collector answers for a mock rule. For clients that a response can be made up for. */
final class Answer {
    int status;
    String reason = "";
    final Headers headers = new Headers();
    byte[] body;

    private Answer() {
    }

    /** With a `delay` the collector takes its time. `timeout`, in milliseconds, is that of the app. */
    static Answer of(Rule rule, String method, int timeout) throws IOException {
        // Not the client of the app: that may have a proxy, keep cookies, or follow where a response points to.
        Socket socket = new Socket(Proxy.NO_PROXY);
        try {
            socket.connect(new InetSocketAddress(Link.host(), Link.PORT), Link.LONG_PATIENCE);
            socket.setSoTimeout(timeout);
            String path = rule.url().substring(rule.url().indexOf("/__mock/"));
            // In 1.0 a body ends when the connection does. There it has no other form.
            socket.getOutputStream().write(Link.bytes((method.equals("HEAD") ? method : "GET") + " " + path + " HTTP/1.0\r\nhost: 127.0.0.1:" + Link.PORT + "\r\n\r\n"));
            InputStream in = new BufferedInputStream(socket.getInputStream());
            Answer answer = new Answer();
            String[] first = line(in).split(" ", 3);
            answer.status = Integer.parseInt(first[1]);
            if (first.length > 2) answer.reason = first[2];
            for (String line; !(line = line(in)).isEmpty(); ) {
                int colon = line.indexOf(':');
                String name = line.substring(0, colon);
                if (!name.equalsIgnoreCase("connection")) answer.headers.add(name, line.substring(colon + 1).trim());
            }
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int count; (count = in.read(buffer)) >= 0; ) body.write(buffer, 0, count);
            answer.body = body.toByteArray();
            return answer;
        } finally {
            socket.close();
        }
    }

    private static String line(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        for (int one; (one = in.read()) != '\n'; ) {
            if (one < 0) throw new IOException("the collector has gone");
            if (one != '\r') line.write(one);
        }
        return line.toString("ISO-8859-1");
    }
}
