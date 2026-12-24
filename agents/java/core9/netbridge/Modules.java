package netbridge;

import java.lang.instrument.Instrumentation;
import java.lang.reflect.AccessibleObject;
import java.lang.reflect.InaccessibleObjectException;
import java.lang.reflect.Method;
import java.util.Collections;

/** Since Java 9 there are modules, which keep some of their classes to themselves. The JVM lets the agent in. */
final class Modules {
    /** The JDK's own way around all that is checked, and where a member has that it is open. */
    private static Object unsafe;
    private static long offset;
    private static Method put;

    private Modules() {
    }

    /** Have a member of `type` be open to the agent. */
    static void open(Instrumentation instrumentation, AccessibleObject member, Class<?> type) {
        if (type.getModule().isNamed() && Runtime.version().major() < 17 && unlock(instrumentation, member)) return;
        try {
            member.setAccessible(true);
        } catch (InaccessibleObjectException closed) {
            letIn(instrumentation, type);
            member.setAccessible(true);
        }
    }

    private static void letIn(Instrumentation instrumentation, Class<?> type) {
        instrumentation.redefineModule(type.getModule(), Collections.emptySet(), Collections.emptyMap(),
            Collections.singletonMap(type.getPackageName(), Collections.singleton(Modules.class.getModule())), Collections.emptySet(), Collections.emptyMap());
    }

    /**
     * Up to Java 16 everybody may open what there was in Java 8. But the first one who does has the JVM print a warning,
     * whether the module lets it in or not, and that one is for the app to get.
     */
    private static synchronized boolean unlock(Instrumentation instrumentation, AccessibleObject member) {
        try {
            if (put == null) {
                Class<?> type = Class.forName("jdk.internal.misc.Unsafe");
                letIn(instrumentation, type);
                unsafe = type.getMethod("getUnsafe").invoke(null);
                offset = (Long) type.getMethod("objectFieldOffset", Class.class, String.class).invoke(unsafe, AccessibleObject.class, "override");
                put = type.getMethod("putBoolean", Object.class, long.class, boolean.class);
            }
            put.invoke(unsafe, member, offset, true);
            return true;
        } catch (ReflectiveOperationException error) {
            Quiet.trouble(error);
            return false;
        }
    }
}
