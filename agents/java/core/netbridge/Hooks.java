package netbridge;

/** Weaver puts calls to these into the methods that have a hook. They are public for that reason alone. */
public final class Hooks {
    private static volatile Hook[] all = new Hook[0];

    private Hooks() {
    }

    /** Returns the number that a hook goes by. */
    static synchronized int add(Hook hook) {
        Hook[] more = java.util.Arrays.copyOf(all, all.length + 1);
        more[all.length] = hook;
        all = more;
        return more.length - 1;
    }

    public static Object before(int number, Object self, Object[] args) throws Throwable {
        Object[] given = args.clone();
        try {
            if (Agent.isBusy()) return null;
            return all[number].before(self, args);
        } catch (Hook.Thrown thrown) {
            throw thrown.getCause();
        } catch (Throwable error) {
            Quiet.trouble(error);
            System.arraycopy(given, 0, args, 0, args.length);
            return null;
        }
    }

    /** A thread of a pool is about to run this job. */
    public static void runs(Object job) {
        try {
            Context.runs(job);
        } catch (Throwable error) {
            Quiet.trouble(error);
        }
    }

    public static boolean isResult(Object state) {
        return state instanceof Hook.Result;
    }

    public static Object resultOf(Object state) {
        return ((Hook.Result) state).value;
    }

    public static Object after(Object result, int number, Object state, Object self, Object[] args) throws Throwable {
        try {
            if (Agent.isBusy()) return result;
            return all[number].after(state, self, args, result);
        } catch (Hook.Thrown thrown) {
            throw thrown.getCause();
        } catch (Throwable error) {
            Quiet.trouble(error);
            return result;
        }
    }

    public static void failed(Throwable error, int number, Object state, Object self, Object[] args) {
        try {
            if (Agent.isBusy()) return;
            all[number].failed(state, self, args, error);
        } catch (Throwable trouble) {
            Quiet.trouble(trouble);
        }
    }
}
