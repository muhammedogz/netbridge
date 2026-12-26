package shop;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * What an app on the JVM does that netbridge has a hand in. Each case is a method without parameters in one of the
 * classes below. It returns what the app gets to see of it, so that this can be compared. The url of a call has the name
 * of its case in it, and for gRPC the metadata has.
 */
public final class Cases {
    static final String ORIGIN = System.getenv("ORIGIN");
    /** No server is there. */
    static final String NOBODY = "http://127.0.0.1:9/";

    /** The first ones are only there from Java 11 on. */
    private static final String[] CLASSES = {"Apache4", "Apache5", "AsyncClients", "AwsClients", "JdkClient", "JdkSecure", "MicronautClients", "NettyClients", "OkHttp", "Secure", "Shops", "Unseen", "UrlConnections", "VertxClients", "WebClients"};
    /** Servers of the app, each a `Site`. */
    private static final String[] SITES = {"HttpServers", "Jetty12", "Jetty9", "OnNetty", "OnVertx", "Tomcat11", "Tomcat9", "Undertow2"};

    private Cases() {
    }

    interface Case {
        Object run() throws Exception;
    }

    /** Read as many bytes as there are, and no further, as a parser of JSON does. The server hasn't said that these are all. */
    static String justEnough(InputStream body) throws IOException {
        try (DataInputStream in = new DataInputStream(body)) {
            byte[] all = new byte["{'route':'json','ok':true}".length()];
            in.readFully(all);
            return new String(all, StandardCharsets.UTF_8);
        }
    }

    /** Has the garbage collected, and then makes another call. That is when netbridge looks for what has gone. */
    static Object collected(Case other) throws Exception {
        for (int i = 0; i < 2; i++) {
            ReferenceQueue<Object> gone = new ReferenceQueue<>();
            WeakReference<Object> one = new WeakReference<>(new Object(), gone);
            System.gc();
            if (gone.remove(5000) != one) throw new IllegalStateException("nothing was collected");
        }
        return other.run();
    }

    public static void run(String[] names) throws Exception {
        for (Map.Entry<String, Case> one : named(names).entrySet()) System.out.println(one.getKey() + " " + seenIn(one.getValue()));
    }

    /** All if there are no names. */
    static Map<String, Case> named(String[] names) throws Exception {
        Map<String, Case> all = all();
        if (names.length > 0) all.keySet().retainAll(namesIn(all.keySet(), names));
        return all;
    }

    /** `ok*` is for all that begin so. */
    private static List<String> namesIn(Collection<String> all, String[] names) {
        List<String> found = new ArrayList<>();
        for (String name : names) {
            for (String one : all) {
                if (name.endsWith("*") ? one.startsWith(name.substring(0, name.length() - 1)) : one.equals(name)) found.add(one);
            }
        }
        return found;
    }

    static Map<String, Case> all() throws Exception {
        Map<String, Case> all = new TreeMap<>();
        for (String name : CLASSES) {
            if (name.startsWith("Jdk") && System.getProperty("java.version").startsWith("1.")) continue;
            for (Method method : methodsOf(name)) {
                if (method.getReturnType() != Object.class || method.getParameterTypes().length > 0 || !Modifier.isStatic(method.getModifiers()) || method.isSynthetic()) continue;
                // Java 11 waits forever there.
                if (method.getName().equals("jdkMapped") && System.getProperty("java.version").startsWith("11.")) continue;
                all.put(method.getName(), () -> method.invoke(null));
            }
        }
        for (String name : SITES) {
            try {
                ((Site) Class.forName("shop." + name).getDeclaredConstructor().newInstance()).addTo(all, name.substring(0, 1).toLowerCase() + name.substring(1));
            } catch (ClassNotFoundException missing) {
                // This app has other ones.
            }
        }
        return all;
    }

    /** None if the library isn't there. */
    private static Method[] methodsOf(String name) {
        try {
            return Class.forName("shop." + name).getDeclaredMethods();
        } catch (ClassNotFoundException | NoClassDefFoundError | ExceptionInInitializerError missing) {
            return new Method[0];
        }
    }

    /** What the app sees in a case, or the error it gets. */
    static String seenIn(Case one) {
        // Another port each time, and what the AWS SDK says about a connection, which may have forgotten its addresses by then.
        return text(resultOf(one)).replaceAll("(127\\.0\\.0\\.1|localhost)(/127\\.0\\.0\\.1)?:\\d{4,}", "HOST").replaceAll("id: 0x\\w+[^\\]]*|PT[\\d.]+S", "SOME");
    }

    static Object resultOf(Case one) {
        try {
            return one.run();
        } catch (InvocationTargetException error) {
            return error(error.getCause());
        } catch (Throwable error) {
            return error(error);
        }
    }

    /** An error with all that are inside of it, as the app can print it. */
    static String error(Throwable error) {
        return error.getClass().getName().replaceFirst(".*\\.", "") + ": " + error.getMessage() + (error.getCause() == null ? "" : " < " + error(error.getCause()));
    }

    private static String text(Object value) {
        if (value instanceof Object[]) value = Arrays.asList((Object[]) value);
        if (!(value instanceof Collection)) return String.valueOf(value).replace("\r", "\\r").replace("\n", "\\n");
        StringBuilder all = new StringBuilder("[");
        for (Object one : (Collection<?>) value) all.append(all.length() > 1 ? ", " : "").append(text(one));
        return all.append(']').toString();
    }

    /** The address of the server that the tests have, for the case that calls this. */
    static String url(String path) {
        // The one that has called, or that of the method which a lambda in it is from.
        String name = new Throwable().getStackTrace()[1].getMethodName().replaceFirst("^lambda\\$(\\w+)\\$.*", "$1");
        return url(path, name);
    }

    static String url(String path, String name) {
        return ORIGIN + path + (path.contains("?") ? "&" : "?") + "case=" + name;
    }
}
