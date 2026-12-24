package netbridge;

import java.util.Base64;
import java.util.Collection;

/** A message to the collector: one object in JSON, written as it comes. */
final class Message {
    private final StringBuilder json = new StringBuilder("{");
    /** Where the body is in there, for when there is no room for it. */
    private int bodyFrom = -1, bodyTo;
    private int bodySize;
    private boolean hasSize;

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
        byte[] part = from == 0 && count == data.length ? data : java.util.Arrays.copyOfRange(data, from, from + count);
        bodyFrom = json.length();
        add("body", new String(Base64.getEncoder().encode(part), java.nio.charset.StandardCharsets.ISO_8859_1));
        bodyTo = json.length();
        bodySize = count;
        return this;
    }

    /** The bytes that a piece had, if there were more than the body has. */
    Message size(long size) {
        hasSize = true;
        return add("size", size);
    }

    Message withoutBody() {
        if (bodyFrom < 0) return this;
        json.delete(bodyFrom, bodyTo);
        if (bodyFrom == 1 && json.length() > 1) json.deleteCharAt(1);
        bodyFrom = -1;
        return hasSize ? this : size(bodySize);
    }

    @Override
    public String toString() {
        return json + "}";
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
