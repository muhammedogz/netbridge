package netbridge;

/** Goes into the agent that FaultWeaver makes. Each method of that calls it with its number. */
public final class Fault {
    /** The one that is to fail. 0 is for none. */
    public static volatile int current = System.getenv("NETBRIDGE_FAULT") == null ? 0 : Integer.parseInt(System.getenv("NETBRIDGE_FAULT"));
    /** Those that were called, once somebody wants to know. */
    public static volatile boolean[] called;

    private Fault() {
    }

    public static void at(int method) {
        boolean[] all = called;
        if (all != null) all[method] = true;
        if (method == current) throw new IllegalStateException("a fault in netbridge");
    }
}
