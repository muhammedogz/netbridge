package netbridge;

/** Errors of the agent. The app gets to see none of them. */
final class Quiet {
    private static final boolean IS_DEBUG = !Env.get("NETBRIDGE_DEBUG").isEmpty();

    private Quiet() {
    }

    static void trouble(Throwable error) {
        // That was meant for the app.
        if (error instanceof InterruptedException) Thread.currentThread().interrupt();
        if (!IS_DEBUG) return;
        StringBuilder text = new StringBuilder("[netbridge] error in the Java agent: ").append(error).append('\n');
        StackTraceElement[] stack = error.getStackTrace();
        for (StackTraceElement at : java.util.Arrays.copyOf(stack, Math.min(stack.length, 10))) text.append("    at ").append(at).append('\n');
        if (error.getCause() != null) text.append("  because of ").append(error.getCause()).append('\n');
        System.err.print(text);
    }
}

final class Env {
    private Env() {
    }

    /** The value of a variable, or an empty text. */
    static String get(String name) {
        String value = System.getenv(name);
        return value == null ? "" : value;
    }
}
