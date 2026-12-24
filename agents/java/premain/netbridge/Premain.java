package netbridge;

import java.lang.instrument.Instrumentation;

/**
 * What -javaagent names. The JVM calls it before the app's main(). It only starts the agent, which is in a jar of its
 * own: an error in here would keep the app from starting. The build marks this class as one for Java 5, so that a JVM
 * which is too old for the agent goes on without it. So nothing newer can be in here.
 */
public final class Premain {
    private Premain() {
    }

    public static void premain(String options, Instrumentation instrumentation) {
        try {
            String version = System.getProperty("java.specification.version");
            if ("1.5".equals(version) || "1.6".equals(version) || "1.7".equals(version)) return;
            // From the manifest's Boot-Class-Path, where the classes of the JDK and of every library find it.
            Class.forName("netbridge.Agent", true, null).getMethod("start", new Class[] {Instrumentation.class}).invoke(null, new Object[] {instrumentation});
        } catch (Throwable error) {
            String debug = System.getenv("NETBRIDGE_DEBUG");
            if (debug != null && debug.length() > 0) {
                System.err.println("[netbridge] the Java agent did not start");
                error.printStackTrace();
            }
        }
    }
}
