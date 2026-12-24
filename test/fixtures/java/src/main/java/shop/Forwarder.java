package shop;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.ServerSocket;
import java.net.Socket;

/** A proxy for the cases that go through one. */
final class Forwarder {
    private static ServerSocket server;

    private Forwarder() {
    }

    static Proxy proxy() throws IOException {
        return new Proxy(Proxy.Type.HTTP, new InetSocketAddress("127.0.0.1", port()));
    }

    static synchronized int port() throws IOException {
        if (server == null) {
            server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            background(() -> {
                while (true) {
                    Socket client = server.accept();
                    background(() -> serve(client));
                }
            });
        }
        return server.getLocalPort();
    }

    private interface Job {
        void run() throws IOException;
    }

    private static void background(Job job) {
        Thread thread = new Thread(() -> {
            try {
                job.run();
            } catch (IOException error) {
                // One side has closed it.
            }
        });
        thread.setDaemon(true);
        thread.start();
    }

    private static String line(InputStream in) throws IOException {
        StringBuilder line = new StringBuilder();
        for (int next; (next = in.read()) >= 0 && next != '\n'; ) if (next != '\r') line.append((char) next);
        return line.toString();
    }

    private static void serve(Socket client) throws IOException {
        String[] first = line(client.getInputStream()).split(" ");
        boolean isTunnel = first[0].equals("CONNECT");
        String[] address = (isTunnel ? first[1] : first[1].split("/")[2]).split(":");
        Socket origin = new Socket(address[0], Integer.parseInt(address[1]));
        if (isTunnel) {
            while (!line(client.getInputStream()).isEmpty()) continue;
            client.getOutputStream().write("HTTP/1.1 200 Connected\r\n\r\n".getBytes("US-ASCII"));
        } else {
            // One request for each connection.
            origin.getOutputStream().write((first[0] + " /" + first[1].split("/", 4)[3] + " HTTP/1.1\r\nConnection: close\r\nX-Proxied: yes\r\n").getBytes("US-ASCII"));
        }
        background(() -> pass(client, origin));
        pass(origin, client);
    }

    private static void pass(Socket from, Socket to) throws IOException {
        try {
            byte[] data = new byte[8192];
            InputStream in = from.getInputStream();
            OutputStream out = to.getOutputStream();
            for (int count; (count = in.read(data)) >= 0; ) out.write(data, 0, count);
        } finally {
            from.close();
            to.close();
        }
    }
}
