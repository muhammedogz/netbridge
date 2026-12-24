package netbridge;

import java.lang.instrument.Instrumentation;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;

/** Since Java 9 the JDK keeps its own classes to itself. The agent is let in by the JVM. */
final class Modules {
    private Modules() {
    }

    static void open(Instrumentation instrumentation, String[] packages) {
        Set<Module> agent = Collections.singleton(Modules.class.getModule());
        for (Module module : ModuleLayer.boot().modules()) {
            Map<String, Set<Module>> opened = new HashMap<>();
            for (String name : Arrays.asList(packages)) {
                if (module.getPackages().contains(name)) opened.put(name, agent);
            }
            if (!opened.isEmpty()) instrumentation.redefineModule(module, Collections.emptySet(), Collections.emptyMap(), opened, Collections.emptySet(), Collections.emptyMap());
        }
    }
}
