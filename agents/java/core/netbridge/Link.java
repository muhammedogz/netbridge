package netbridge;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The connection to the collector: one POST to /ingest that stays open, with a line of JSON for each message. The
 * answer to it is the list of mock rules, and again that list whenever it changes.
 *
 * - One thread writes and one reads, so that the app never waits for either. Both are daemons, and don't keep a process
 *   alive.
 * - Messages go out as they come, so what a process did right before it crashed is known. When the process ends, so does
 *   the connection: that tells the collector that calls which are still open won't finish.
 * - The app waits for the collector twice at most, and not for long: with the first call, as there may be a mock rule for
 *   it, and when it ends.
 */
final class Link {
    static final int PORT = Integer.parseInt(Env.get("NETBRIDGE_PORT"));
    static final String TOKEN = Env.get("NETBRIDGE_TOKEN");

    private static final byte[] HEAD = bytes("POST /ingest HTTP/1.1\r\n"
        + "host: 127.0.0.1:" + PORT + "\r\n"
        + "content-type: application/x-ndjson\r\n"
        + "x-netbridge-token: " + TOKEN + "\r\n"
        // This request lasts as long as the process does.
        + "x-netbridge-live: 1\r\n"
        + "x-netbridge-agent: java\r\n"
        + "transfer-encoding: chunked\r\n"
        // Once it has taken in the last of it, the collector is to close the connection: close() waits for that.
        + "connection: close\r\n\r\n");

    /** Milliseconds that connecting may take. */
    private static final int PATIENCE = 300;
    /** Milliseconds that a call waits for the first list of rules, and the end of the process for all to be told. */
    static final int LONG_PATIENCE = 2000;
    /** Milliseconds until the next try, once the collector is gone. Twice as many after each that failed. */
    private static final int RETRY = 1000, MAX_RETRY = 60000;
    /**
     * Characters that may wait for a slow collector. Past it messages go without their bodies, past twice that not at
     * all: a tool for debugging must never be the reason why the app runs out of memory. An app with little of it leaves
     * less for them.
     */
    private static final int MAX_UNSENT = (int) Math.min(32 * 1024 * 1024, Runtime.getRuntime().maxMemory() / 32);

    /** Whoever has it may read and change all that follows. Nobody waits for the network in the meantime. */
    private static final Object LOCK = new Object();
    private static final ArrayDeque<Message> QUEUE = new ArrayDeque<Message>();
    private static long waiting;
    private static Thread writer;
    /** The one that is there now. Threads of an earlier one see by it that they are. */
    private static Socket socket;
    /** Whether the first list of rules has come. Only the collector sends one, and nobody else is told anything. */
    private static volatile boolean isKnown;
    private static volatile Rule[] rules = Rule.NONE;
    /** The app doesn't wait for the collector any longer than until then. */
    private static long waitUntil;
    private static long retryAt = now();
    private static int retry = RETRY;
    /** The process ends: whether all is written, and whether nothing comes anymore. */
    private static boolean isEnding, isOver;
    /** The .proto files that the collector has got over this connection. */
    private static final Set<String> FILES = new HashSet<String>();

    private Link() {
    }

    private static long now() {
        return System.nanoTime() / 1000000;
    }

    static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }

    /** Whether a call to there isn't one to show. To netbridge itself an app may talk to read the list of its calls, or to change the mock rules. */
    static boolean isOwn(String host, int port) {
        return port == PORT && ("127.0.0.1".equals(host) || "localhost".equals(host)) || Agent.isForBuild();
    }

    /** The app is about to make calls. Connect while it goes on. */
    static void getReady() {
        synchronized (LOCK) {
            connect();
        }
    }

    /** Tell the collector something. */
    static void send(Message message) {
        synchronized (LOCK) {
            if (waiting > 2 * MAX_UNSENT || !connect()) return;
            if (waiting > MAX_UNSENT) message.withoutBody();
            waiting += message.length();
            message.isWaiting = true;
            QUEUE.add(message);
            LOCK.notifyAll();
        }
    }

    /** Add the next piece of a body to the message with the last one, if that is still here. */
    static boolean extend(Message last, byte[] data, int from, int count) {
        if (last == null) return false;
        synchronized (LOCK) {
            int length = last.length();
            if (!last.isWaiting || !last.grow(data, from, count)) return false;
            waiting += last.length() - length;
            return true;
        }
    }

    /** Have a connection, or one that is being made. The messages of a process belong into one. */
    private static boolean connect() {
        if (writer != null) return true;
        if (isOver || now() - retryAt < 0) return false;
        End.watch();
        waitUntil = now() + LONG_PATIENCE;
        writer = inBackground("netbridge writer", new Runnable() {
            @Override
            public void run() {
                write();
            }
        });
        return true;
    }

    private static Thread inBackground(String name, Runnable job) {
        // Not in the group of the app, which may look at its threads.
        ThreadGroup group = Thread.currentThread().getThreadGroup();
        while (group != null && group.getParent() != null) group = group.getParent();
        Thread thread = new Thread(group, job, name, 256 * 1024);
        thread.setDaemon(true);
        thread.setContextClassLoader(null);
        // The app may have one for all threads, which ends the process.
        thread.setUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread thread, Throwable error) {
                Quiet.trouble(error);
            }
        });
        thread.start();
        return thread;
    }

    static InetAddress host() throws IOException {
        return InetAddress.getByAddress(new byte[] {127, 0, 0, 1});
    }

    private static Socket dial() throws IOException {
        // Without this one a proxy for all sockets would get it.
        Socket one = new Socket(Proxy.NO_PROXY);
        try {
            one.setTcpNoDelay(true);
            one.connect(new InetSocketAddress(host(), PORT), PATIENCE);
            return one;
        } catch (IOException error) {
            one.close();
            throw error;
        }
    }

    private static void write() {
        Socket own = null;
        try {
            own = dial();
            final InputStream in = own.getInputStream();
            OutputStream out = own.getOutputStream();
            out.write(HEAD);
            final Socket shared = own;
            synchronized (LOCK) {
                socket = own;
            }
            inBackground("netbridge reader", new Runnable() {
                @Override
                public void run() {
                    read(shared, in);
                }
            });
            while (true) {
                List<Message> messages = new ArrayList<Message>();
                int length = 0;
                boolean isLast;
                synchronized (LOCK) {
                    while (socket == own && (!isKnown || QUEUE.isEmpty() && !isEnding)) LOCK.wait();
                    if (socket != own) return;
                    while (!QUEUE.isEmpty() && length < 65536) {
                        Message next = QUEUE.remove();
                        next.isWaiting = false;
                        length += next.length();
                        messages.add(next);
                    }
                    isLast = isEnding && QUEUE.isEmpty();
                }
                if (!messages.isEmpty()) {
                    StringBuilder lines = new StringBuilder(length + messages.size());
                    for (Message message : messages) lines.append(message).append('\n');
                    byte[] data = bytes(lines.toString());
                    ByteArrayOutputStream frame = new ByteArrayOutputStream(data.length + 16);
                    frame.write(bytes(Integer.toHexString(data.length) + "\r\n"));
                    frame.write(data);
                    frame.write(bytes("\r\n"));
                    frame.writeTo(out);
                }
                synchronized (LOCK) {
                    if (socket == own) waiting -= length;
                }
                if (isLast) {
                    out.write(bytes("0\r\n\r\n"));
                    return;
                }
            }
        } catch (IOException error) {
            disconnect(own);
        } catch (Throwable error) {
            Quiet.trouble(error);
            disconnect(own);
        }
    }

    /** Take in what the collector sends, for as long as there is a connection. */
    private static void read(Socket own, InputStream in) {
        try {
            ByteArrayOutputStream line = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            for (int count; (count = in.read(buffer)) >= 0; ) {
                for (int i = 0; i < count; i++) {
                    if (buffer[i] != '\n') {
                        line.write(buffer[i]);
                        continue;
                    }
                    String text = line.toString("UTF-8");
                    line.reset();
                    if (text.startsWith("[")) {
                        met(own, Rule.listIn(text));
                    } else if (text.startsWith("HTTP/") && !text.contains(" 200 ")) {
                        return; // that is not the collector
                    }
                }
            }
        } catch (IOException error) {
            // It is gone.
        } catch (Throwable error) {
            Quiet.trouble(error);
        } finally {
            disconnect(own);
        }
    }

    private static void met(Socket own, Rule[] now) {
        boolean isFirst;
        synchronized (LOCK) {
            if (socket != own) return;
            rules = now;
            isFirst = !isKnown;
            isKnown = true;
            retry = RETRY;
            LOCK.notifyAll();
        }
        if (isFirst) Terminal.announce();
    }

    private static void disconnect(Socket own) {
        try {
            if (own != null) own.close();
        } catch (IOException error) {
            // So it was closed before.
        }
        synchronized (LOCK) {
            if (own != socket) return;
            socket = null;
            writer = null;
            isKnown = false;
            rules = Rule.NONE; // nobody is there who could answer for them
            retryAt = now() + retry;
            retry = Math.min(2 * retry, MAX_RETRY);
            for (Message message : QUEUE) message.isWaiting = false;
            QUEUE.clear();
            waiting = 0;
            FILES.clear();
            LOCK.notifyAll();
        }
    }

    /** The mock rules as they are now. */
    static Rule[] rules() {
        if (isKnown) return rules;
        // The first list is waited for, by all threads that make a call.
        synchronized (LOCK) {
            if (connect()) waitFor(false);
        }
        return rules;
    }

    /** Wait until the collector has answered, or until the connection is over. */
    private static void waitFor(boolean end) {
        boolean isInterrupted = false;
        while (writer != null && (end || !isKnown)) {
            long left = waitUntil - now();
            if (left <= 0) break;
            try {
                LOCK.wait(left);
            } catch (InterruptedException error) {
                // That was meant for the app. It isn't for long.
                isInterrupted = true;
            }
        }
        if (isInterrupted) Thread.currentThread().interrupt();
    }

    /**
     * Whether the collector would answer a call for a mock rule. Before it ends, it takes no more connections, but still
     * listens to those it has.
     */
    static boolean takesCalls() {
        // A virtual thread can't connect while it has one.
        boolean isInterrupted = Thread.interrupted();
        try {
            Socket probe = dial();
            // One that is reset leaves nothing behind that takes up a port for a while.
            probe.setSoLinger(true, 0);
            probe.close();
            return true;
        } catch (IOException error) {
            rules = Rule.NONE;
            return false;
        } finally {
            if (isInterrupted) Thread.currentThread().interrupt();
        }
    }

    /** The process ends. Write what is left, and close without cutting anything off. */
    static void close() {
        synchronized (LOCK) {
            isEnding = isOver = true;
            if (writer == null) return;
            waitUntil = now() + LONG_PATIENCE;
            LOCK.notifyAll();
            // The reader sees the end of the connection, once the collector has all.
            waitFor(true);
        }
    }

    /** Tell the collector what the types in .proto files look like, unless it knows. Each has its name and what is in it. */
    static void sendFiles(Map<String, byte[]> files) {
        List<String> unknown = new ArrayList<String>();
        synchronized (LOCK) {
            for (Map.Entry<String, byte[]> file : files.entrySet()) {
                if (FILES.add(file.getKey())) unknown.add(java.util.Base64.getEncoder().encodeToString(file.getValue()));
            }
            if (!unknown.isEmpty()) send(new Message().add("kind", "types").add("files", unknown));
        }
    }
}
