package netbridge;

import java.util.List;

/**
 * The REST client of Quarkus, which has Vert.x make its calls, on one of the threads of that. This takes the lines along
 * from where the app has asked for the call. With a Uni that is not where it begins either.
 */
final class Quarkus {
    private static final String CLIENT = "org/jboss/resteasy/reactive/client/", CONTEXT = "org.jboss.resteasy.reactive.client.impl.RestClientRequestContext";
    /** By what is made for a call: first its invoker, and then its context. */
    private static final Attached<List<Message>> STACKS = new Attached<List<Message>>();
    /** Those of the call that begins in this thread. */
    private static final ThreadLocal<List<Message>> BEGINS = new ThreadLocal<List<Message>>();

    private Quarkus() {
    }

    static void addTo(Weaver weaver) {
        weaver.add(CLIENT + "impl/InvocationBuilderImpl", "rx", "()", ASKED)
            .add(CLIENT + "impl/AsyncInvokerImpl", "performRequestInternal", "Z)", BEGUN)
            .add("org/jboss/resteasy/reactive/common/core/AbstractResteasyReactiveContext", "run", "()", RUNS)
            .add(CLIENT + "handlers/ClientSendRequestHandler", "handle", "RestClientRequestContext;)", SENDS);
    }

    /** `rx()` returns an invoker, for one call that begins once someone subscribes. */
    private static final Hook ASKED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            STACKS.put(result, Lines.ofApp());
            return result;
        }
    };

    /** `performRequestInternal(method, entity, type, …)` of an invoker makes a context, and runs that. */
    private static final Hook BEGUN = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            List<Message> stack = STACKS.get(self);
            BEGINS.set(stack != null ? stack : Lines.ofApp());
            return null;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            BEGINS.remove();
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            BEGINS.remove();
        }
    };

    /** `run()` of a context. The requests of a server have one too. */
    private static final Hook RUNS = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            List<Message> stack = BEGINS.get();
            if (stack != null && self.getClass().getName().equals(CONTEXT)) STACKS.put(self, stack);
            return null;
        }
    };

    /** `handle(context)` has Vert.x make the request. */
    private static final Hook SENDS = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Vertx.STACK.set(STACKS.get(args[0]));
            return null;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            Vertx.STACK.remove();
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            Vertx.STACK.remove();
        }
    };
}
