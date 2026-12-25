package shop;

import static shop.Cases.url;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Authenticator;
import java.net.HttpURLConnection;
import java.net.PasswordAuthentication;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.TreeMap;

/** With what the JDK has had from the start. */
final class UrlConnections {
    private UrlConnections() {
    }

    static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }

    static byte[] all(InputStream in) throws IOException {
        ByteArrayOutputStream all = new ByteArrayOutputStream();
        byte[] buffer = new byte[1000];
        for (int count; (count = in.read(buffer)) >= 0; ) all.write(buffer, 0, count);
        in.close();
        return all.toByteArray();
    }

    static String read(InputStream in) throws IOException {
        return in == null ? "nothing" : new String(all(in), StandardCharsets.UTF_8);
    }

    private static HttpURLConnection to(String url) throws IOException {
        return (HttpURLConnection) new URL(url).openConnection();
    }

    private static HttpURLConnection post(String url, String body) throws IOException {
        HttpURLConnection connection = to(url);
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        try (OutputStream out = connection.getOutputStream()) {
            out.write(bytes(body));
        }
        return connection;
    }

    static Object openStream() throws IOException {
        try (InputStream in = new URL(url("/json")).openStream()) {
            return read(in);
        }
    }

    static Object urlGet() throws IOException {
        HttpURLConnection connection = to(url("/json") + "#part");
        connection.setRequestProperty("X-Of", "the app");
        Map<String, Object> headers = new TreeMap<>(connection.getRequestProperties());
        String body = read(connection.getInputStream());
        return new Object[] {headers, connection.getResponseCode(), connection.getResponseMessage(), connection.getHeaderField(0), connection.getContentType(), connection.getURL(), body};
    }

    static Object urlProxied() throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url("/json")).openConnection(Forwarder.proxy());
        return new Object[] {connection.getResponseCode(), connection.usingProxy(), read(connection.getInputStream())};
    }

    static Object urlPost() throws IOException {
        HttpURLConnection connection = post(url("/echo"), "one ü");
        return new Object[] {connection.getResponseCode(), read(connection.getInputStream())};
    }

    /** It goes out while the app writes it. */
    static Object urlUpload() throws IOException {
        HttpURLConnection connection = to(url("/echo"));
        connection.setRequestMethod("PUT");
        connection.setDoOutput(true);
        connection.setChunkedStreamingMode(5);
        OutputStream out = connection.getOutputStream();
        out.write(bytes("one "));
        out.write('t');
        out.write(bytes("two"), 1, 2);
        out.close();
        return read(connection.getInputStream());
    }

    /** The app takes its time with the body, and what has sent the request is garbage by then. */
    static Object urlCollected() throws Exception {
        InputStream body = post(url("/echo"), "one ü").getInputStream();
        return new Object[] {Cases.collected(() -> read(to(url("/json")).getInputStream())), read(body)};
    }

    static Object urlUploadOfKnownLength() throws IOException {
        HttpURLConnection connection = to(url("/echo"));
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(3);
        try (OutputStream out = connection.getOutputStream()) {
            out.write(bytes("one"));
        }
        return read(connection.getInputStream());
    }

    static Object urlUploadTooLong() throws IOException {
        HttpURLConnection connection = to(url("/echo"));
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(3);
        try (OutputStream out = connection.getOutputStream()) {
            out.write(bytes("four"));
        }
        return read(connection.getInputStream());
    }

    static Object urlRedirect() throws IOException {
        HttpURLConnection connection = to(url("/moved"));
        return new Object[] {read(connection.getInputStream()), connection.getResponseCode(), connection.getURL().getPath()};
    }

    static Object urlNoRedirect() throws IOException {
        HttpURLConnection connection = to(url("/moved"));
        connection.setInstanceFollowRedirects(false);
        return new Object[] {connection.getResponseCode(), read(connection.getInputStream())};
    }

    static Object urlNotFound() throws IOException {
        HttpURLConnection connection = to(url("/nowhere"));
        return new Object[] {Cases.resultOf(connection::getInputStream), connection.getResponseCode(), read(connection.getErrorStream())};
    }

    static Object urlStatusOnly() throws IOException {
        return to(url("/json")).getResponseCode();
    }

    static Object urlHead() throws IOException {
        HttpURLConnection connection = to(url("/json"));
        connection.setRequestMethod("HEAD");
        return new Object[] {connection.getResponseCode(), connection.getContentLength(), read(connection.getInputStream())};
    }

    static Object urlGzip() throws IOException {
        HttpURLConnection connection = to(url("/gzip"));
        return read(new java.util.zip.GZIPInputStream(connection.getInputStream()));
    }

    static Object urlRefused() throws IOException {
        return to(Cases.NOBODY + "?case=urlRefused").getResponseCode();
    }

    static Object urlClosedByTheServer() throws IOException {
        return to(url("/boom")).getResponseCode();
    }

    /** The app reads a little of a long answer, and has enough. */
    static Object urlGivenUp() throws IOException {
        HttpURLConnection connection = to(url("/slow?times=600"));
        int first = connection.getInputStream().read();
        connection.disconnect();
        return first;
    }

    /** Asked for a password, it sends the request again over the same connection. */
    static Object urlPassword() throws IOException {
        Authenticator.setDefault(new Authenticator() {
            @Override
            protected PasswordAuthentication getPasswordAuthentication() {
                return new PasswordAuthentication("app", "secret".toCharArray());
            }
        });
        HttpURLConnection connection = to(url("/private"));
        return new Object[] {connection.getResponseCode(), read(connection.getInputStream())};
    }

    /** The second one goes out over the connection of the first, which the server has dropped by then, and once more over a new one. */
    static Object urlDropped() throws Exception {
        Object first = read(to(url("/reset")).getInputStream());
        // The server drops the connection after 20 ms, or later on a busy machine.
        Thread.sleep(1000);
        HttpURLConnection second = to(url("/reset"));
        // Not for the next case.
        second.setRequestProperty("Connection", "close");
        second.setDoOutput(true);
        second.getOutputStream().write(bytes("again"));
        return new Object[] {first, second.getResponseCode(), read(second.getInputStream())};
    }

    static Object urlJustEnough() throws IOException {
        return Cases.justEnough(to(url("/json")).getInputStream());
    }

    static Object urlTooSlow() throws IOException {
        HttpURLConnection connection = to(url("/slow?times=600"));
        connection.setReadTimeout(50);
        return read(connection.getInputStream());
    }

    /** More than is kept of a body. */
    static Object urlBig() throws IOException {
        return all(to(url("/big?kb=300")).getInputStream()).length;
    }
}
