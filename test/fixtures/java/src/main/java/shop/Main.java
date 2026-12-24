package shop;

import java.util.Arrays;

/** `java … shop.Main <what> [arguments]`: `Cases`, `Mocks`, `Ends` or `Faults`, each a class with a run(). */
public final class Main {
    private Main() {
    }

    public static void main(String[] args) throws Exception {
        Class.forName("shop." + args[0]).getMethod("run", String[].class).invoke(null, (Object) Arrays.copyOfRange(args, 1, args.length));
        // The pools of some clients would keep the process here for a while.
        System.out.flush();
        System.exit(0);
    }
}
