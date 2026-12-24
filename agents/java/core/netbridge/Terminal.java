package netbridge;

import java.lang.management.ManagementFactory;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/** The process, and who looks at it. */
final class Terminal {
    private Terminal() {
    }

    static long pid() {
        try {
            // Since Java 9. The other way loads a lot of classes.
            Object handle = Class.forName("java.lang.ProcessHandle").getMethod("current").invoke(null);
            return (Long) Class.forName("java.lang.ProcessHandle").getMethod("pid").invoke(handle);
        } catch (Exception error) {
            String name = ManagementFactory.getRuntimeMXBean().getName();
            return Long.parseLong(name.substring(0, name.indexOf('@')));
        }
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "").startsWith("Windows");
    }

    private static boolean isTerminal() {
        if (isWindows()) return System.console() != null;
        try {
            Path stderr = Paths.get("/dev/fd/2");
            // A terminal is a device that sends characters, and so is /dev/null.
            boolean isDevice = ((Integer) Files.getAttribute(stderr, "unix:mode") & 0170000) == 0020000;
            return isDevice && !Files.getAttribute(stderr, "unix:rdev").equals(Files.getAttribute(Paths.get("/dev/null"), "unix:rdev"));
        } catch (Exception error) {
            return false;
        }
    }

    /** For a person at a terminal only: a program that runs this one may read what it prints. */
    static void announce() {
        if (Env.get("NETBRIDGE_QUIET").equals("1") || !isTerminal()) return;
        byte[] line = Link.bytes("[netbridge] capturing HTTP in pid " + pid() + (isWindows() ? " -> " : " \u2192 ") + "http://localhost:" + Link.PORT + "\n");
        System.err.write(line, 0, line.length);
        System.err.flush();
    }
}
