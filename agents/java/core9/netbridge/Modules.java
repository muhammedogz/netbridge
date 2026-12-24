package netbridge;

import java.lang.instrument.Instrumentation;
import java.util.Collections;

/** Since Java 9 there are modules, which keep some of their classes to themselves. The JVM lets the agent in. */
final class Modules {
    private Modules() {
    }

    static void open(Instrumentation instrumentation, Class<?> type) {
        instrumentation.redefineModule(type.getModule(), Collections.emptySet(), Collections.emptyMap(),
            Collections.singletonMap(type.getPackageName(), Collections.singleton(Modules.class.getModule())), Collections.emptySet(), Collections.emptyMap());
    }
}
