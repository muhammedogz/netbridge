package shop;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.nio.file.StandardOpenOption;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** `Others <what> [arguments]`: what the tests need besides the cases. */
public final class Others {
    private Others() {
    }

    public static void run(String[] args) throws Exception {
        String more = args.length > 1 ? args[1] : null;
        switch (args[0]) {
            case "storm":
                storm();
                break;
            case "long":
                System.out.println(send(Cases.ORIGIN + "/echo", text(Integer.parseInt(more))).length());
                break;
            case "slow":
                slow(text(Integer.parseInt(more)));
                break;
            case "slowThenHalted":
                slow(text(Integer.parseInt(more)));
                System.out.flush();
                Runtime.getRuntime().halt(0);
            case "backlog":
                backlog(text(200_000));
                break;
            case "interrupted":
                Thread.currentThread().interrupt();
                System.out.println(statusOf("held", "") + " " + Thread.interrupted());
                break;
            case "goesOn":
                goesOn();
                break;
            case "own":
                // Netbridge itself, for the calls that it knows.
                for (String host : new String[] {"localhost", "127.0.0.1"}) System.out.println(Work.read(to("http://" + host + ":" + System.getenv("NETBRIDGE_PORT") + "/api/requests")));
                break;
            case "odd":
                for (String path : new String[] {"more", "cut", "chunks", "nonsense", "switch", "silent"}) {
                    System.out.println(path + " " + Cases.seenIn(() -> Work.read(to("http://127.0.0.1:" + more + "/" + path))));
                }
                break;
            case "asked":
                // What JAVA_TOOL_OPTIONS brings along besides netbridge.
                System.out.println(System.getProperty("shop.asked") + " " + Work.read(to(Cases.ORIGIN + "/json")));
                break;
            default:
                throw new IllegalArgumentException(args[0]);
        }
    }

    private static String text(int length) {
        char[] all = new char[length];
        Arrays.fill(all, 'x');
        return new String(all);
    }

    private static HttpURLConnection to(String url) throws IOException {
        return (HttpURLConnection) new URL(url).openConnection();
    }

    private static HttpURLConnection sent(String url, String body) throws IOException {
        HttpURLConnection connection = to(url);
        connection.setDoOutput(true);
        connection.getOutputStream().write(body.getBytes("US-ASCII"));
        return connection;
    }

    private static String send(String url, String body) throws Exception {
        return Work.read(sent(url, body));
    }

    /** Many calls at the same time. Prints how many got the answer that was meant for them. */
    private static void storm() throws Exception {
        AtomicInteger right = new AtomicInteger();
        ExecutorService pool = Executors.newFixedThreadPool(32);
        for (int i = 0; i < 300; i++) {
            int n = i;
            pool.submit(() -> send(Cases.ORIGIN + "/echo?n=" + n, "body " + n).equals("{\"echoed\":\"body " + n + "\"}") && right.incrementAndGet() > 0);
        }
        pool.shutdown();
        pool.awaitTermination(1, TimeUnit.MINUTES);
        System.out.println(right);
    }

    private static String statusOf(String name, String body) {
        try {
            HttpURLConnection connection = sent(Cases.ORIGIN + "/echo?" + name, body);
            int status = connection.getResponseCode();
            UrlConnections.read(status < 400 ? connection.getInputStream() : connection.getErrorStream());
            return "" + status;
        } catch (IOException error) {
            return error.getMessage();
        }
    }

    /** A call, two more once there is a line to read, and it ends with another one. */
    private static void slow(String body) throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
        System.out.println(statusOf("mocked", body));
        in.readLine();
        long start = System.nanoTime();
        // If each of them waited for netbridge, that would be four seconds.
        System.out.println(statusOf("two", body) + " " + statusOf("three", body) + " " + (System.nanoTime() - start > 3_500_000_000L ? "late" : "at once"));
        in.readLine();
    }

    /** Far more to tell than there is memory for. */
    private static void backlog(String body) throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
        System.out.println(statusOf("mocked", body));
        in.readLine();
        int count = 0;
        for (int i = 0; i < 300; i++) if (statusOf("many", body).equals("200")) count++;
        System.out.println(count);
        in.readLine();
    }

    private static void tell(String text) throws IOException {
        Files.write(Paths.get("told"), (text + "\n").getBytes("UTF-8"), StandardOpenOption.CREATE, StandardOpenOption.APPEND);
    }

    /** A call, and five more once there is a file called `gone`. What comes of them is in a file, as nobody may be there to read it. */
    private static void goesOn() throws Exception {
        tell(statusOf("mocked", ""));
        for (int i = 0; i < 3000 && !Files.exists(Paths.get("gone")); i++) Thread.sleep(10);
        long start = System.nanoTime();
        StringBuilder all = new StringBuilder();
        for (int i = 0; i < 5; i++) all.append(statusOf("mocked", "")).append(' ');
        tell(all.toString().trim());
        tell(System.nanoTime() - start < 5_000_000_000L ? "at once" : "late");
    }
}
