package netbridge;

import java.lang.reflect.Method;

/** The end of the process. The app can still make calls in its own shutdown hooks, so ours has to run after them. */
final class End {
    private static boolean isWatched;

    private End() {
    }

    /** Runtime.halt() leaves out all that runs at the end, and a call may have come right before it. */
    static void addTo(Weaver weaver) {
        weaver.add("java/lang/Shutdown", "halt", "(I)", new Hook() {
            @Override
            Object before(Object self, Object[] args) {
                Link.close();
                return null;
            }
        });
    }

    /** Only once there is something to end. */
    static synchronized void watch() {
        if (isWatched) return;
        isWatched = true;
        Runnable close = new Runnable() {
            @Override
            public void run() {
                try {
                    Link.close();
                } catch (Throwable error) {
                    Quiet.trouble(error);
                }
            }
        };
        try {
            Method add = Its.method(Class.forName("java.lang.Shutdown"), "add", 3);
            // The JDK has the first three: for the console, for the hooks of the app, and for files to delete.
            for (int slot = 9; slot > 2; slot--) {
                try {
                    Its.invoke(add, null, slot, false, close);
                    return;
                } catch (Throwable taken) {
                    // The next one, then.
                }
            }
        } catch (Throwable error) {
            Quiet.trouble(error);
        }
        try {
            Runtime.getRuntime().addShutdownHook(new Thread(null, close, "netbridge end"));
        } catch (IllegalStateException error) {
            // It is ending already.
        }
    }
}
