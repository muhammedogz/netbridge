package netbridge;

import java.io.IOException;
import java.net.ConnectException;
import java.net.URLEncoder;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** A mock rule. The collector has them, and sends a new list whenever they change. It also knows how to answer for one. */
final class Rule {
    static final Rule[] NONE = {};

    private final boolean isEnabled, isExact;
    private final String method, pattern, fail;
    final String id;
    /** `response` and `fail` keep a call from the real backend, `delay` holds the answer back. */
    final String action;
    /** How long the answer is held back, in milliseconds. */
    final int delay;

    private Rule(Map<?, ?> json) {
        id = (String) json.get("id");
        isEnabled = isThere(json.get("enabled"));
        isExact = isThere(json.get("exact"));
        method = json.get("method") instanceof String ? (String) json.get("method") : "";
        pattern = (String) json.get("url");
        fail = json.get("fail") instanceof String ? (String) json.get("fail") : "";
        delay = json.get("delayMs") instanceof Double ? ((Double) json.get("delayMs")).intValue() : 0;
        action = !fail.isEmpty() ? "fail" : isThere(json.get("response")) ? "response" : "delay";
    }

    private static boolean isThere(Object value) {
        return value != null && value != Boolean.FALSE;
    }

    static Rule[] listIn(String json) {
        List<?> list = (List<?>) Json.read(json);
        Rule[] rules = new Rule[list.size()];
        for (int i = 0; i < rules.length; i++) rules[i] = new Rule((Map<?, ?>) list.get(i));
        return rules;
    }

    /** The first rule that applies to a call. */
    static Rule of(String method, String url) {
        for (Rule rule : Link.rules()) {
            if (!rule.matches(method.toUpperCase(Locale.ROOT), url)) continue;
            // The app would get an error of ours if nobody were there to answer.
            return rule.isDiverted() && !Link.takesCalls() ? null : rule;
        }
        return null;
    }

    private boolean matches(String ofCall, String url) {
        if (!isEnabled || !method.isEmpty() && !method.equals(ofCall)) return false;
        if (isExact) return url.equals(pattern);
        url = url.toLowerCase(Locale.ROOT);
        // `*` is for anything, so that what is between two of them can be looked for from left to right.
        String[] parts = pattern.toLowerCase(Locale.ROOT).split("\\*", -1);
        if (parts.length == 1) return url.contains(parts[0]);
        if (!url.startsWith(parts[0])) return false;
        int at = parts[0].length();
        for (int i = 1; i < parts.length - 1; i++) {
            int found = url.indexOf(parts[i], at);
            if (found < 0) return false;
            at = found + parts[i].length();
        }
        String last = parts[parts.length - 1];
        return url.length() - at >= last.length() && url.endsWith(last);
    }

    /** Whether the call never gets to the real backend. */
    boolean isDiverted() {
        return !action.equals("delay");
    }

    /** Where the collector answers for this rule. The token could be a header, but then the app would see one more in its request. */
    String url() {
        return "http://127.0.0.1:" + Link.PORT + "/__mock/" + encoded(id) + "?token=" + encoded(Link.TOKEN);
    }

    private static String encoded(String text) {
        try {
            return URLEncoder.encode(text, "UTF-8").replace("+", "%20");
        } catch (IOException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /** What to ask the collector for its answer with. In 1.0 a body ends when the connection does. There it has no other form. */
    byte[] request(String method) {
        return Link.bytes((method.equals("HEAD") ? method : "GET") + " " + url().substring(url().indexOf("/__mock/")) + " HTTP/1.0\r\nhost: 127.0.0.1:" + Link.PORT + "\r\n\r\n");
    }

    /** What a call fails with if the rule says so. */
    ConnectException refused() {
        return new ConnectException("Connection refused (" + fail + ")");
    }

    /**
     * Hold back the answer. False if `timeout`, in milliseconds, is over before that. An interrupt is for the app to
     * see: reading from a slow server would go on too.
     */
    boolean hold(int timeout) {
        boolean isInTime = timeout <= 0 || delay < timeout, isInterrupted = false;
        long until = System.nanoTime() + (isInTime ? delay : timeout) * 1000000L;
        for (long left; (left = until - System.nanoTime()) > 0; ) {
            try {
                java.util.concurrent.TimeUnit.NANOSECONDS.sleep(left);
            } catch (InterruptedException error) {
                isInterrupted = true;
            }
        }
        if (isInterrupted) Thread.currentThread().interrupt();
        return isInTime;
    }
}
