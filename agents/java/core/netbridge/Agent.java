package netbridge;

import java.lang.instrument.Instrumentation;
import java.util.ArrayList;
import java.util.List;

/**
 * netbridge inside of an app on the JVM. It tells the collector about the HTTP calls that the app makes, and about the
 * requests that its server gets.
 */
public final class Agent {
    /** Packages of the JDK that it has to see into. */
    private static final String[] PACKAGES = {
        "java.lang", "java.io", "java.util.concurrent", "sun.net.www", "sun.net.www.http", "sun.net.www.protocol.http", "sun.net.www.protocol.https", "jdk.internal.net.http", "jdk.internal.net.http.frame", "sun.net.httpserver",
    };
    /** Programs that build an app, or start it in a process of its own. What those download isn't the app's. */
    private static final String[] TOOLS = {
        "org.gradle.wrapper.", "org.gradle.launcher.", "org.gradle.internal.daemon.", "org.jetbrains.kotlin.", "org.apache.maven.wrapper.", "scala.tools.", "sbt.", "xsbt.", "jdk.", "com.sun.tools.", "sun.tools.",
    };

    /** Set while the agent itself uses what it has hooks in. */
    private static final ThreadLocal<Boolean> BUSY = new ThreadLocal<Boolean>();

    private Agent() {
    }

    static boolean isBusy() {
        return BUSY.get() != null;
    }

    static void busy(boolean isSo) {
        if (isSo) BUSY.set(true);
        else BUSY.remove();
    }

    public static void start(Instrumentation instrumentation) throws Exception {
        if (Env.get("NETBRIDGE_PORT").isEmpty() || isTool()) return;
        try {
            Class.forName("netbridge.Modules").getDeclaredMethod("open", Instrumentation.class, String[].class).invoke(null, instrumentation, PACKAGES);
        } catch (ClassNotFoundException | UnsupportedClassVersionError older) {
            // Java 8 has nothing that is closed.
        }
        Weaver weaver = new Weaver();
        Context.addTo(weaver);
        UrlConnections.addTo(weaver);
        JdkHttp.addTo(weaver);
        instrumentation.addTransformer(weaver, true);
        List<Class<?>> loaded = new ArrayList<Class<?>>();
        for (Class<?> type : instrumentation.getAllLoadedClasses()) {
            if (weaver.knows(type.getName()) && instrumentation.isModifiableClass(type)) loaded.add(type);
        }
        if (!loaded.isEmpty()) instrumentation.retransformClasses(loaded.toArray(new Class<?>[0]));
    }

    private static boolean isTool() {
        String command = System.getProperty("sun.java.command", "");
        for (String tool : TOOLS) {
            if (command.startsWith(tool)) return true;
        }
        // Started by its jar, as gradlew does it.
        return command.contains("gradle-wrapper.jar") || command.contains("maven-wrapper.jar");
    }
}
