package netbridge;

import java.util.ArrayList;
import java.util.List;

/** The stack of the current thread, with the classes that the methods are of. */
class Frames {
    static final class Frame {
        final Class<?> type;
        final String method, file;
        final int line;

        Frame(Class<?> type, String method, String file, int line) {
            this.type = type;
            this.method = method;
            this.file = file;
            this.line = line;
        }
    }

    private static final Frames FRAMES = find();

    private static Frames find() {
        try {
            return (Frames) Class.forName("netbridge.Frames9").getDeclaredConstructor().newInstance();
        } catch (Throwable older) {
            return new Frames();
        }
    }

    /** The innermost first. */
    static List<Frame> now() {
        return FRAMES.walk();
    }

    /** Java 8 has the classes in one place, and the lines in another. */
    private static final class Classes extends SecurityManager {
        Class<?>[] now() {
            return getClassContext();
        }
    }

    List<Frame> walk() {
        Class<?>[] types = new Classes().now();
        StackTraceElement[] lines = new Throwable().getStackTrace();
        List<Frame> frames = new ArrayList<Frame>(types.length);
        // Calls by reflection are only in one of them.
        for (int i = 0, at = 0; i < lines.length; i++) {
            int found = at;
            while (found < types.length && !types[found].getName().equals(lines[i].getClassName())) found++;
            if (found == types.length) continue;
            frames.add(new Frame(types[found], lines[i].getMethodName(), lines[i].getFileName(), lines[i].getLineNumber()));
            at = found + 1;
        }
        return frames;
    }
}
