package netbridge;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collection;

/** A message to the collector: one object in JSON, written as it comes. */
final class Message {
    /** Bytes of a body that small pieces are put together to. */
    private static final int ENOUGH = 4096;

    private final StringBuilder json = new StringBuilder("{");
    /** Not in there yet, as there can be more to come, or no room for it. */
    private byte[] body;
    private int bodySize;
    private boolean hasSize;
    /** Whether it is in the queue of the link, which nobody else may ask. */
    boolean isWaiting;

    private Message name(String name) {
        if (json.length() > 1) json.append(',');
        write(json, name);
        json.append(':');
        return this;
    }

    Message add(String name, String value) {
        if (value != null) write(name(name).json, value);
        return this;
    }

    Message add(String name, long value) {
        name(name).json.append(value);
        return this;
    }

    Message add(String name, double value) {
        // Not as in 1.7E12, which is fine too but harder to read.
        long thousandths = Math.round(value * 1000);
        name(name).json.append(thousandths / 1000).append('.').append(Long.toString(1000 + thousandths % 1000), 1, 4);
        return this;
    }

    /** Leaves out what is false. */
    Message add(String name, boolean value) {
        if (value) name(name).json.append(true);
        return this;
    }

    Message add(String name, Message value) {
        if (value != null) name(name).json.append(value);
        return this;
    }

    /** Messages, texts, or pairs of texts. */
    Message add(String name, Collection<?> values) {
        if (values == null) return this;
        name(name).json.append('[');
        String between = "";
        for (Object value : values) {
            json.append(between);
            between = ",";
            if (value instanceof String[]) {
                json.append('[');
                write(json, ((String[]) value)[0]);
                json.append(',');
                write(json, ((String[]) value)[1]);
                json.append(']');
            } else if (value instanceof Message) {
                json.append(value);
            } else {
                write(json, String.valueOf(value));
            }
        }
        json.append(']');
        return this;
    }

    Message body(byte[] data, int from, int count) {
        // The app goes on using its own.
        body = Arrays.copyOfRange(data, from, from + count);
        bodySize = count;
        return this;
    }

    /** Add the next piece to the body, for an app that reads byte by byte. */
    boolean grow(byte[] data, int from, int count) {
        if (body == null || hasSize || bodySize + count > ENOUGH) return false;
        if (bodySize + count > body.length) body = Arrays.copyOf(body, Math.min(ENOUGH, 2 * (bodySize + count)));
        System.arraycopy(data, from, body, bodySize, count);
        bodySize += count;
        return true;
    }

    /** The bytes that a piece had, if there were more than the body has. */
    Message size(long size) {
        hasSize = true;
        return add("size", size);
    }

    Message withoutBody() {
        if (body == null) return this;
        body = null;
        return hasSize ? this : size(bodySize);
    }

    /** About as many characters as it has. */
    int length() {
        return json.length() + (body == null ? 2 : 12 + (bodySize + 2) / 3 * 4);
    }

    @Override
    public String toString() {
        if (body == null) return json + "}";
        String text = new String(Base64.getEncoder().encode(bodySize == body.length ? body : Arrays.copyOf(body, bodySize)), StandardCharsets.ISO_8859_1);
        return json + (json.length() > 1 ? "," : "") + "\"body\":\"" + text + "\"}";
    }

    static void write(StringBuilder json, String text) {
        json.append('"');
        for (int i = 0; i < text.length(); i++) {
            char one = text.charAt(i);
            if (one == '"' || one == '\\') json.append('\\').append(one);
            // Half of a pair on its own can't be written in UTF-8.
            else if (one < ' ' || Character.isSurrogate(one)) json.append("\\u").append(Integer.toHexString(0x10000 | one), 1, 5);
            else json.append(one);
        }
        json.append('"');
    }
}
