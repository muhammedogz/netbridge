package shop;

import java.lang.reflect.Field;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Has the methods of the agent fail, one after the other, and compares what the app sees in the cases that come by that
 * method with what it sees otherwise. The agent for this is one that FaultWeaver has gone over, and the file has the
 * names that it printed: `Faults <file> <part> <of parts> cases…`, or `Faults <file> <name of a method> cases…`.
 */
public final class Faults {
    /** The app's own way leads through these. All that they do is to catch what goes wrong in the others. */
    private static final String[] IN_THE_WAY = {"Hooks.before(", "Hooks.after(", "Hooks.failed(", "Hooks.runs(", "Hooks.isResult(", "Hooks.resultOf(", "Quiet.", "StandIn.invoke(", "StandIn.pass(", "JdkHttp$Tell.accept(", "Context$Inherited.childValue(", "ReactorNetty$Signed.apply(", "ReactorNetty$Watching.invoke(", "Vertx$Handler.invoke(", "Netty$Later.run(", "Netty$Release.run(", "Aws$Told.accept(", "Micronaut$Connected.apply(", "Micronaut$Told."};

    /** The cases to try with each method, and the milliseconds from which on one of them is enough. With FAULTS in the environment it is all of them. */
    private static final int MOST = 5, SLOW = 90;
    private static final boolean IS_THOROUGH = System.getenv("FAULTS") != null;
    private static final String FOREVER = "waiting forever";

    private static final ExecutorService POOL = Executors.newCachedThreadPool((job) -> {
        Thread thread = new Thread(job);
        thread.setDaemon(true);
        return thread;
    });

    private Faults() {
    }

    private static String see(Cases.Case one) throws Exception {
        try {
            // Not in this thread, which would wait too if one does.
            return POOL.submit(() -> Cases.seenIn(one)).get(10, TimeUnit.SECONDS);
        } catch (TimeoutException error) {
            return FOREVER;
        }
    }

    private static boolean isInTheWay(String method) {
        for (String one : IN_THE_WAY) if (method.startsWith(one)) return true;
        return false;
    }

    public static void run(String[] args) throws Exception {
        List<String> methods = Files.readAllLines(Paths.get(args[0]));
        boolean isOne = !args[1].matches("\\d+");
        Map<String, Cases.Case> cases = Cases.named(Arrays.copyOfRange(args, isOne ? 2 : 3, args.length));
        Class<?> fault = Class.forName("netbridge.Fault", true, null);
        Field current = fault.getField("current"), called = fault.getField("called");

        // The first time some of it is only getting ready.
        for (Cases.Case one : cases.values()) see(one);
        Map<String, String> expected = new LinkedHashMap<>();
        Map<String, boolean[]> ways = new LinkedHashMap<>();
        Set<String> slow = new HashSet<>();
        for (Map.Entry<String, Cases.Case> one : cases.entrySet()) {
            boolean[] way = new boolean[methods.size() + 1];
            called.set(null, way);
            long from = System.nanoTime();
            String seen = see(one.getValue());
            if (System.nanoTime() - from > TimeUnit.MILLISECONDS.toNanos(SLOW)) slow.add(one.getKey());
            // On a machine that has too much to do. That says nothing about the case.
            for (int again = 0; again < 2 && seen.equals(FOREVER); again++) seen = see(one.getValue());
            expected.put(one.getKey(), seen);
            ways.put(one.getKey(), way);
        }
        called.set(null, null);

        int tried = 0, idle = 0;
        for (int i = 0; i < methods.size(); i++) {
            String method = methods.get(i);
            if (isOne ? !method.startsWith(args[1]) : i % Integer.parseInt(args[2]) != Integer.parseInt(args[1]) || isInTheWay(method)) continue;
            List<String> names = new ArrayList<>(cases.keySet());
            int way = i + 1;
            names.removeIf((name) -> !ways.get(name)[way]);
            // Some are on the way of every case. Each of them has others.
            Collections.rotate(names, i);
            int count = 0, countSlow = 0;
            for (String name : names) {
                if (!isOne && !IS_THOROUGH && (count == MOST || slow.contains(name) && countSlow++ > 0)) continue;
                count++;
                current.set(null, i + 1);
                String seen = see(cases.get(name));
                current.set(null, 0);
                if (!seen.equals(expected.get(name))) System.out.println(method + " fails: " + name + " is " + seen + ", not " + expected.get(name));
            }
            tried++;
            if (names.isEmpty()) {
                idle++;
                if (IS_THOROUGH) System.out.println("idle: " + method);
            }
        }
        for (String name : cases.keySet()) {
            String seen = see(cases.get(name));
            if (!seen.equals(expected.get(name))) System.out.println("in the end " + name + " is " + seen + ", not " + expected.get(name));
        }
        System.out.println("tried " + tried + " methods, " + idle + " of them are not called in the cases");
    }
}
