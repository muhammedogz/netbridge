package netbridge;

import java.util.Arrays;

/**
 * What is to happen around a method of the JDK or of a library. Weaver puts the calls to it into that method. Whatever
 * goes wrong in here stays in here, except for a Thrown.
 */
abstract class Hook {
    /** For one that returns nothing. It is there from the beginning, so that nothing can go wrong once something else is to run in its place. */
    static final Result NOTHING = new Result(null);

    /** Before the method. It may change `args`. What it returns is for the other two. With a Result the method doesn't run. */
    Object before(Object self, Object[] args) throws Throwable {
        return null;
    }

    /** After it. Returns what the method is to return, which mostly is `result`. */
    Object after(Object state, Object self, Object[] args, Object result) throws Throwable {
        return result;
    }

    /** It ended with an error, which the app gets as it is. */
    void failed(Object state, Object self, Object[] args, Throwable error) throws Throwable {
    }

    /** What a method is to return without having run. */
    static final class Result {
        final Object value;

        Result(Object value) {
            this.value = value;
        }
    }

    /** An error that the app is to get, as a mock rule wants it. */
    static final class Thrown extends Exception {
        Thrown(Throwable error) {
            super(null, error, false, false);
            // From the first method on that isn't ours.
            StackTraceElement[] stack = error.getStackTrace();
            int own = 0;
            while (own < stack.length && stack[own].getClassName().startsWith("netbridge.")) own++;
            error.setStackTrace(Arrays.copyOfRange(stack, own, stack.length));
        }
    }
}
