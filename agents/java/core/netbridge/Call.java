package netbridge;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.lang.management.ManagementFactory;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

/** One call, as it is told to the collector. Every method sends a message. After the last one they do nothing. */
final class Call {
    /** Bytes of each body that are passed on. Of the rest only their number is. */
    private static final int LIMIT = limit();
    /** Milliseconds between two messages that have nothing but that number. */
    private static final int COUNT_EVERY = 100;
    static final long PID = pid();
    private static final String PREFIX = PID + "-" + UUID.randomUUID().toString().substring(0, 8) + "-";
    private static final AtomicLong COUNT = new AtomicLong();

    private static long pid() {
        try {
            // Since Java 9. The other way loads a lot of classes.
            Object handle = Class.forName("java.lang.ProcessHandle").getMethod("current").invoke(null);
            return (Long) Class.forName("java.lang.ProcessHandle").getMethod("pid").invoke(handle);
        } catch (Exception error) {
            String name = ManagementFactory.getRuntimeMXBean().getName();
            return Long.parseLong(name.substring(0, name.indexOf('@')));
        }
    }

    private static int limit() {
        try {
            return Integer.parseInt(Env.get("NETBRIDGE_BODY_LIMIT"));
        } catch (NumberFormatException error) {
            return 256 * 1024;
        }
    }

    /** For each side, the bytes that may still be passed on, and those that are counted but not told yet. */
    private static final class Side {
        int room = LIMIT;
        long counted, all;
        /** The last message with nothing but bytes. */
        Message last;
    }

    private final String id = PREFIX + COUNT.incrementAndGet();
    /** Milliseconds since 1970. The time never jumps, as that of the system does whenever it is set. */
    private final double epoch = System.currentTimeMillis() - ticks();
    private final Side sent = new Side(), received = new Side();
    private double toldAt;
    private boolean isAnswered;
    /** Others ask for it without waiting. */
    private volatile boolean isOver;
    /** What there is to tell about the answer while the app has to wait for it, each with its phase. Null if it doesn't. */
    private List<Object[]> held;
    /** The bytes that the response has, if it says so. */
    private long expected = -1;

    private static double ticks() {
        return System.nanoTime() / 1e6;
    }

    /** `more`: what else there is to say from the start. */
    Call(String method, String url, Headers headers, Call parent, Message more) {
        tell("start", more.add("pid", PID).add("method", method).add("url", url).add("headers", headers.list).add("parentId", parent == null ? null : parent.id));
    }

    private void tell(String phase, Message message) {
        if (isOver) return;
        if (held != null && !phase.equals("request")) {
            held.add(new Object[] {phase, message});
            return;
        }
        toldAt = epoch + ticks();
        Link.send(message.add("id", id).add("phase", phase).add("ts", toldAt));
    }

    boolean isOver() {
        return isOver;
    }

    /** From here on the app has to wait for the answer, whenever that comes. The collector hears of it when the app does. */
    synchronized void hold() {
        held = new ArrayList<Object[]>();
    }

    synchronized void release() {
        if (held == null) return;
        List<Object[]> all = held;
        held = null;
        for (Object[] one : all) {
            tell((String) one[0], (Message) one[1]);
            if (one[0].equals("end")) isOver = true;
        }
    }

    /** The headers as they went out, if they are not the ones from the start. */
    void request(Headers headers) {
        request(headers, null);
    }

    /** `url`: another one than that from the start, or null. */
    synchronized void request(Headers headers, String url) {
        tell("request", new Message().add("headers", headers.list).add("url", url));
    }

    /** How many of this many bytes there is still room for. Only those need to be in the array for the next piece, whose count is that of all. */
    synchronized int wantedOfRequest(long count) {
        return (int) Math.min(sent.room, count);
    }

    synchronized int wantedOfResponse(long count) {
        return (int) Math.min(received.room, count);
    }

    void requestBody(byte[] data, int from, int count, String type) {
        piece("request", sent, data, from, count, type);
    }

    /** Whether the app has something of the answer. */
    synchronized boolean isAnswered() {
        return isAnswered && held == null;
    }

    synchronized void response(int status, String reason, Headers headers, boolean isHttp2) {
        isAnswered = true;
        String length = headers.get("content-length");
        expected = length != null && length.matches("\\d{1,18}") ? Long.parseLong(length) : -1;
        tell("response", new Message().add("status", status).add("statusText", reason == null ? "" : reason).add("headers", headers.list).add("http2", isHttp2));
    }

    void responseBody(byte[] data, int from, int count, String type) {
        piece("body", received, data, from, count, type);
    }

    /** With a type it is a whole message, which counts even if it is empty. */
    private synchronized void piece(String phase, Side side, byte[] data, int from, int count, String type) {
        if (isOver || count <= 0 && type == null) return;
        int part = Math.min(side.room, count);
        long size = count + side.counted;
        side.all += count;
        side.room -= part;
        if (part == 0 && size > 0 && epoch + ticks() - toldAt < COUNT_EVERY) {
            side.counted = size;
            return;
        }
        side.counted = 0;
        boolean isPlain = type == null && size == part;
        if (!isPlain || !Link.extend(side.last, data, from, part)) {
            Message message = new Message();
            if (part > 0 || size == 0) message.body(data, from, part);
            if (size != part) message.size(size);
            tell(phase, message.add("type", type));
            side.last = isPlain ? message : null;
        }
        // Few look for more after the last one.
        if (side == received && side.all == expected) finish("end", new Message());
    }

    /** The app has it all. */
    void end() {
        finish("end", new Message());
    }

    /** `isCancelled`: the app has closed it before it came to the end. Most of those who know the length don't look for that. */
    synchronized void end(boolean isCancelled, List<String[]> trailers, Message grpc) {
        if (received.all == expected) isCancelled = false;
        finish("end", new Message().add("cancelled", isCancelled).add("trailers", trailers).add("grpc", grpc));
    }

    void fail(Throwable error) {
        fail(describe(error), null);
    }

    void fail(String error, Message grpc) {
        finish("error", new Message().add("error", error).add("grpc", grpc));
    }

    private synchronized void finish(String phase, Message message) {
        if (isOver) return;
        // That is all that the app gets then.
        if (phase.equals("error")) held = null;
        if (sent.counted > 0) tell("request", new Message().size(sent.counted));
        if (received.counted > 0) message.size(received.counted);
        tell(phase, message);
        isOver = held == null;
    }

    /** The one that tells the reason. Clients wrap it in others, some of which say nothing. */
    static String describe(Throwable error) {
        Throwable reason = error;
        for (Throwable inner = error.getCause(); inner != null && inner != reason; inner = inner.getCause()) {
            boolean isNew = inner.getMessage() != null && (reason.getMessage() == null || !reason.getMessage().contains(inner.getMessage()));
            // An error of the network says more than what a client makes of it. But if time was up, it is what came of that.
            if ((isNew && !(reason instanceof InterruptedIOException) || !(reason instanceof IOException)) && inner instanceof IOException) reason = inner;
        }
        String name = reason.getClass().getSimpleName();
        return reason.getMessage() == null ? name : name + ": " + reason.getMessage();
    }
}
