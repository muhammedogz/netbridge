package netbridge;

import java.io.File;
import java.net.URI;
import java.net.URL;
import java.security.CodeSource;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** The lines of code a call is made from. */
final class Lines {
    /** Lines of the app to keep. */
    private static final int MAX = 5;
    /** What sends what others ask it to. */
    private static final String[] CLIENTS = {
        "okhttp3.", "okio.", "retrofit2.", "feign.", "org.apache.http.", "org.apache.hc.", "org.apache.commons.httpclient.", "io.grpc.", "com.google.protobuf.", "com.google.common.",
        "org.springframework.", "org.eclipse.jetty.", "org.apache.catalina.", "org.apache.tomcat.", "io.undertow.", "io.netty.", "reactor.", "io.vertx.", "io.micronaut.", "org.asynchttpclient.", "software.amazon.awssdk.", "io.quarkus.", "io.smallrye.", "org.jboss.",
        "org.gradle.", "worker.org.gradle.", "org.apache.maven.", "kotlin.", "kotlinx.", "scala.", "groovy.", "org.codehaus.groovy.", "clojure.", "com.intellij.", "org.junit.", "org.testng.", "jakarta.", "javax.", "org.glassfish.jersey.", "kong.unirest.", "io.opentelemetry.",
    };
    private static final String[] SOURCES = {
        "src/main/java", "src/main/kotlin", "src/main/scala", "src/main/groovy", "src/test/java", "src/test/kotlin", "src/test/scala", "src/test/groovy",
        "src/integrationTest/java", "src/integrationTest/kotlin", "app", "test", "src",
    };

    private Lines() {
    }

    /** Where a class is from. */
    private static final class Origin {
        /** The folder or the jar. Null for the JDK, and for classes that were made while the app runs. */
        File place;
        boolean isOfApp;
        /** The folder of its file in the project, or the file itself. */
        String folder;
        /** The files that were found for it: one class can be from several, as in Kotlin. */
        final ConcurrentHashMap<String, String> files = new ConcurrentHashMap<String, String>();
    }

    private static final ClassValue<Origin> ORIGINS = new ClassValue<Origin>() {
        @Override
        protected Origin computeValue(Class<?> type) {
            Origin origin = new Origin();
            try {
                find(type, origin);
            } catch (Exception error) {
                Quiet.trouble(error);
            }
            return origin;
        }
    };

    private static void find(Class<?> type, Origin origin) throws Exception {
        CodeSource code = type.getClassLoader() == null ? null : type.getProtectionDomain().getCodeSource();
        if (code == null || code.getLocation() == null) {
            // Only since Java 12 the classes of `java Shop.java` know their file.
            if (type.getClassLoader() == null || SOURCE == null || !type.getClassLoader().getClass().getName().startsWith(LAUNCHER)) return;
            origin.place = SOURCE;
            origin.isOfApp = true;
            return;
        }
        // As in jar:nested:/app/shop.jar/!BOOT-INF/classes/!/ for one that Spring Boot has packed.
        String url = code.getLocation().toString();
        if (url.startsWith("jrt:")) return;
        boolean isPacked = url.contains("BOOT-INF/classes") || url.contains("WEB-INF/classes");
        origin.place = fileIn(url);
        boolean isSource = origin.place.getPath().endsWith(".java");
        String name = type.getName();
        if (url.contains("BOOT-INF/lib") || url.contains("WEB-INF/lib")) {
            origin.isOfApp = false;
        } else if (isPacked || !origin.place.isFile() || isSource) {
            origin.isOfApp = true;
        } else {
            origin.isOfApp = origin.place.equals(MAIN) && !isClient(name) || isNextToSources(origin.place) || isOfQuarkus(origin.place);
        }
        // The folder of its package. `java Shop.java` runs a file without one.
        origin.folder = isSource ? null : name.substring(0, name.lastIndexOf('.') + 1).replace('.', '/');
    }

    /** What compiles and runs a source file that is given to `java`. */
    static final String LAUNCHER = "com.sun.tools.javac.launcher.";
    private static final File SOURCE = source();

    private static File source() {
        Matcher command = Pattern.compile("\\S*\\Q" + LAUNCHER + "\\E\\S+ (.+?\\.java)( .*)?").matcher(System.getProperty("sun.java.command", ""));
        return command.matches() ? new File(command.group(1)).getAbsoluteFile() : null;
    }

    /** The jar that the process was started with: its name, or the class in it. There can be libraries in there too. */
    private static final File MAIN = main();

    private static File main() {
        String main = System.getProperty("sun.java.command", "").split(" ")[0];
        if (main.endsWith(".jar")) return new File(main).getAbsoluteFile();
        // With a module in front, as in shop/shop.Main.
        String name = main.substring(main.indexOf('/') + 1);
        URL found = name.isEmpty() || isClient(name) ? null : ClassLoader.getSystemResource(name.replace('.', '/') + ".class");
        return found == null || !found.getProtocol().equals("jar") ? null : fileIn(found.toString());
    }

    /** A file or a folder in a url that has more around it. */
    private static File fileIn(String url) {
        String path = url.replaceFirst("^(jar:)?(nested:|file:)", "").replaceFirst("/?!.*", "");
        // Spaces and such are written as in any URL. A plus is itself.
        return new File(URI.create("file:" + path.replace(" ", "%20")).getPath());
    }

    /** A jar of another part of the same project. */
    private static boolean isNextToSources(File jar) {
        File build = jar.getParentFile();
        if (build != null && build.getName().equals("libs")) build = build.getParentFile();
        return build != null && (build.getName().equals("target") || build.getName().equals("build")) && new File(build.getParentFile(), "src/main").isDirectory();
    }

    /** The jar of the app in what Quarkus builds: quarkus-app/app/shop.jar, with quarkus-app/quarkus-run.jar to start it. */
    private static boolean isOfQuarkus(File jar) {
        File app = jar.getParentFile();
        return app != null && app.getName().equals("app") && new File(app.getParentFile(), "quarkus-run.jar").isFile();
    }

    /** If the file isn't on this machine, its path in the project has to do. */
    private static String fileOf(Origin origin, String name) {
        if (origin.folder == null) return origin.place.getPath();
        String file = origin.files.get(name);
        if (file == null) origin.files.put(name, file = find(origin.place, origin.folder, name));
        return file;
    }

    private static String find(File place, String folder, String name) {
        // From target/classes, build/classes/java/main, bin or out/production/shop to the project.
        File up = place;
        for (int i = 0; i < 6 && up != null; i++, up = up.getParentFile()) {
            for (String sources : SOURCES) {
                File root = new File(up, sources);
                if (!root.isDirectory()) continue;
                // Kotlin leaves out the folders that all files would have.
                for (String rest = folder; ; rest = rest.substring(rest.indexOf('/') + 1)) {
                    File file = new File(root, rest + name);
                    if (file.isFile()) return file.getPath();
                    if (rest.isEmpty()) break;
                }
            }
            File next = new File(up, folder + name);
            if (next.isFile()) return next.getPath();
        }
        return folder + name;
    }

    private static boolean isClient(String type) {
        for (String client : CLIENTS) {
            if (type.startsWith(client)) return true;
        }
        return false;
    }

    /** Made by protoc, as `ShopGrpc$ShopBlockingStub`. */
    private static boolean isStub(String type) {
        return (type.contains("Grpc$") || type.contains("GrpcKt$")) && (type.endsWith("Stub") || type.endsWith("$MethodHandlers"));
    }

    /** Whether it is the app that has called something of the JDK here, and not a library. */
    static boolean isFromApp() {
        for (Frames.Frame frame : Frames.now()) {
            Origin origin = ORIGINS.get(frame.type);
            // Languages have functions for what the JDK can do.
            if (origin.place != null && !frame.type.getName().matches("(kotlin|scala|groovy|org\\.codehaus\\.groovy|clojure)\\..*")) return origin.isOfApp;
        }
        return false;
    }

    /** The app's lines on the way to here, the innermost first. Without any, the library that makes the call. */
    static List<Message> ofApp() {
        List<Message> own = new ArrayList<Message>();
        Message guest = null;
        String last = null;
        for (Frames.Frame frame : Frames.now()) {
            Origin origin = ORIGINS.get(frame.type);
            if (origin.place == null) continue;
            if (origin.isOfApp) {
                // What a framework has made of a class of the app has no lines.
                if (frame.line <= 0 || frame.file == null || frame.method.startsWith("access$") || isStub(frame.type.getName())) continue;
                String file = fileOf(origin, frame.file), here = file + ":" + frame.line;
                // A lambda, and what called it in that same line.
                if (here.equals(last)) own.remove(own.size() - 1);
                else if (own.size() == MAX) break;
                last = here;
                own.add(new Message().add("file", file).add("line", frame.line).add("name", nameOf(frame)));
            } else if (guest == null && !isClient(frame.type.getName())) {
                guest = new Message().add("file", origin.place.getPath()).add("name", nameOf(frame));
            }
        }
        if (own.isEmpty() && guest != null) own.add(guest);
        return own;
    }

    /** As in the code. A lambda in find() is a method `lambda$find$0`, and in Kotlin `find$lambda$0` or a class `ShopKt$find$1`. */
    private static String nameOf(Frames.Frame frame) {
        String[] parts = frame.type.getName().substring(frame.type.getName().lastIndexOf('.') + 1).split("\\$");
        String type = parts[0], method = frame.method;
        if (method.startsWith("lambda$")) {
            method = method.split("\\$")[1];
            if (method.equals("new")) method = "<init>";
        } else {
            if (method.contains("$lambda$")) method = method.substring(0, method.indexOf("$lambda$"));
            boolean isNamed = false;
            for (int i = 1; i < parts.length; i++) {
                // A class in a class has a name, one without is a number.
                if (parts[i].isEmpty() || Character.isDigit(parts[i].charAt(0))) continue;
                if (Character.isUpperCase(parts[i].charAt(0))) type = parts[i];
                // After the function there can be a variable that the lambda is for.
                else if (!isNamed) method = parts[i];
                isNamed = Character.isLowerCase(parts[i].charAt(0));
            }
        }
        if (method.equals("<init>")) return "new " + type;
        return method.equals("<clinit>") ? type : type + "." + method;
    }
}
