package netbridge;

import java.lang.instrument.Instrumentation;
import java.lang.reflect.AccessibleObject;
import java.util.ArrayList;
import java.util.List;

/**
 * netbridge inside of an app on the JVM. It tells the collector about the HTTP calls that the app makes, and about the
 * requests that its server gets.
 */
public final class Agent {
    /** Programs that build an app, or start it in a process of its own. What those download isn't the app's. */
    private static final String[] TOOLS = {
        "org.gradle.wrapper.", "org.gradle.launcher.", "org.gradle.internal.daemon.", "org.jetbrains.kotlin.", "org.apache.maven.wrapper.", "scala.tools.", "sbt.", "xsbt.", "jdk.", "com.sun.tools.", "sun.tools.",
        "com.oracle.svm.", "com.android.",
    };

    private static Instrumentation instrumentation;

    private Agent() {
    }

    /** Have a member of `type` be open to the agent, also if the class is in a module that isn't. */
    static void open(AccessibleObject member, Class<?> type) {
        if (System.getProperty("java.specification.version", "").startsWith("1.")) {
            member.setAccessible(true);
            return;
        }
        try {
            Class.forName("netbridge.Modules").getDeclaredMethod("open", Instrumentation.class, AccessibleObject.class, Class.class).invoke(null, instrumentation, member, type);
        } catch (ReflectiveOperationException error) {
            Quiet.trouble(error);
        }
    }

    public static void start(Instrumentation instrumentation) throws Exception {
        if (Env.get("NETBRIDGE_PORT").isEmpty() || isTool()) return;
        Agent.instrumentation = instrumentation;
        Weaver weaver = new Weaver();
        Context.addTo(weaver);
        UrlConnections.addTo(weaver);
        JdkHttp.addTo(weaver);
        OkHttp.addTo(weaver);
        Apache.addTo(weaver);
        Servers.addTo(weaver);
        Grpc.addTo(weaver);
        Netty.addTo(weaver);
        Http2.addTo(weaver);
        ReactorNetty.addTo(weaver);
        Vertx.addTo(weaver);
        Quarkus.addTo(weaver);
        AsyncHttp.addTo(weaver);
        Aws.addTo(weaver);
        Micronaut.addTo(weaver);
        Unseen.addTo(weaver);
        End.addTo(weaver);
        instrumentation.addTransformer(weaver, true);
        List<Class<?>> loaded = new ArrayList<Class<?>>();
        for (Class<?> type : instrumentation.getAllLoadedClasses()) {
            if (weaver.knows(type.getName()) && instrumentation.isModifiableClass(type)) loaded.add(type);
        }
        if (!loaded.isEmpty()) instrumentation.retransformClasses(loaded.toArray(new Class<?>[0]));
    }

    /** Maven runs some apps in its own process, and gets libraries in there too. */
    private static final boolean IS_MAVEN = System.getProperty("sun.java.command", "").startsWith("org.codehaus.plexus.classworlds.launcher.");

    /** Whether a call that this thread makes is for the build. */
    static boolean isForBuild() {
        if (!IS_MAVEN) return false;
        for (Frames.Frame frame : Frames.now()) {
            String type = frame.type.getName();
            if (type.startsWith("org.eclipse.aether.") || type.startsWith("org.apache.maven.wagon.")) return true;
        }
        return false;
    }

    private static boolean isTool() {
        String command = System.getProperty("sun.java.command", "");
        // `java Shop.java`: the compiler runs the app in its own process.
        if (command.contains(Lines.LAUNCHER)) return false;
        for (String tool : TOOLS) {
            if (command.startsWith(tool)) return true;
        }
        // Started by its jar, as gradlew does it.
        return command.contains("gradle-wrapper.jar") || command.contains("maven-wrapper.jar");
    }
}
