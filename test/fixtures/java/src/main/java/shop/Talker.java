package shop;

import java.io.DataInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.security.MessageDigest;
import java.util.Base64;

/** A server for WebSockets, which says each short text back. Whoever asks for something else never gets an answer. */
final class Talker {
    private static ServerSocket server;

    private Talker() {
    }

    static synchronized String url(String path) throws IOException {
        if (server == null) {
            server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            Forwarder.background(() -> {
                while (true) {
                    Socket client = server.accept();
                    Forwarder.background(() -> talk(client));
                }
            });
        }
        return "http://127.0.0.1:" + server.getLocalPort() + path;
    }

    @SuppressWarnings("deprecation")
    private static void talk(Socket client) throws Exception {
        try (Socket socket = client) {
            DataInputStream in = new DataInputStream(socket.getInputStream());
            String key = null;
            for (String line; !(line = in.readLine()).isEmpty(); ) if (line.toLowerCase().startsWith("sec-websocket-key:")) key = line.split(": ")[1];
            if (key == null) while (in.read() >= 0) continue;
            byte[] hash = MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes("US-ASCII"));
            socket.getOutputStream().write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + Base64.getEncoder().encodeToString(hash) + "\r\n\r\n").getBytes("US-ASCII"));
            for (int kind; (kind = in.read()) >= 0; ) {
                byte[] mask = new byte[4], data = new byte[in.read() & 127];
                in.readFully(mask);
                in.readFully(data);
                for (int i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
                socket.getOutputStream().write(new byte[] {(byte) kind, (byte) data.length});
                socket.getOutputStream().write(data);
                // That was the last one.
                if ((kind & 15) == 8) return;
            }
        }
    }
}
