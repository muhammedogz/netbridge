package netbridge;

import java.lang.reflect.Field;

/**
 * Which request the app's server is handling here. A new thread goes on with that of the one that made it. A job for a
 * pool has it attached, and stays the object that it is: the app may compare it, or look for it in the queue.
 */
final class Context {
    /**
     * A thread that a library has made while the app was handling a request may be there for that request, or for all
     * that follow. So it has the request for only as long as that isn't over.
     */
    private static final class Lent {
        final Call inbound;

        Lent(Call inbound) {
            this.inbound = inbound;
        }
    }

    /** A Call, or one that is lent. */
    private static final class Inherited extends InheritableThreadLocal<Object> {
        /** Within `new Thread()` of the app, where an error in here would be one for the app. */
        @Override
        protected Object childValue(Object parent) {
            try {
                return passedOn(parent);
            } catch (Throwable error) {
                Quiet.trouble(error);
                return null;
            }
        }
    }

    private static final Inherited INBOUND = new Inherited();
    private static final Attached<Call> JOBS = new Attached<Call>();

    private Context() {
    }

    private static Object passedOn(Object value) {
        Call inbound = in(value);
        return inbound == null || Lines.isFromApp() ? inbound : new Lent(inbound);
    }

    private static Call in(Object value) {
        if (!(value instanceof Lent)) return (Call) value;
        Call inbound = ((Lent) value).inbound;
        return inbound.isOver() ? null : inbound;
    }

    static Call inbound() {
        return in(INBOUND.get());
    }

    /** Returns the one that was there before. */
    static Call enter(Call inbound) {
        Object before = INBOUND.get();
        if (before != inbound) INBOUND.set(inbound);
        return in(before);
    }

    static void carry(Object job) {
        Call inbound = inbound();
        // A virtual thread that goes on is a job too, and has the request already.
        if (inbound != null && !job.getClass().getName().startsWith("java.lang.VirtualThread")) JOBS.put(job, inbound);
    }

    static void runs(Object job) {
        enter(JOBS.remove(job));
    }

    /** The first argument is a job for later, or for another thread. */
    private static final Hook PASSED_ON = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            carry(args[0]);
            return null;
        }
    };

    /** What it runs on is that job. It may be run in the middle of another one, or more than once. */
    private static final Hook RUN = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Call inbound = JOBS.get(self);
            // What a pool makes of a plain Runnable or Callable.
            if (inbound == null && self.getClass().getName().startsWith("java.util.concurrent.ForkJoinTask$")) inbound = JOBS.get(jobIn(self));
            return inbound == null ? null : during(inbound);
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            goBack(state);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            goBack(state);
        }
    };
    private static final Object NOBODY = new Object();

    /** Returns what goBack() needs to have the one from before again. */
    static Object during(Call inbound) {
        Call before = enter(inbound);
        return before == null ? NOBODY : before;
    }

    static void goBack(Object state) {
        if (state != null) enter(state == NOBODY ? null : (Call) state);
    }

    /** The run() of a thread that is there for all requests that follow, and not only for the one that it was made for. */
    private static final Hook FOR_ALL = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            enter(null);
            return null;
        }
    };

    /** `safeExecute(task)` of an event loop. What that does between two tasks belongs to no request, unless Netty knows better. */
    private static final Hook TASK = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            return during(JOBS.remove(args[0]));
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            goBack(state);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            goBack(state);
        }
    };

    /** `interceptContinuation(continuation)` has the rest of a coroutine for its dispatcher, whatever that goes on after. */
    private static final Hook SUSPENDED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            carry(result);
            return result;
        }
    };

    /** The next part of a coroutine. One that doesn't belong to a request runs in between those that do. */
    private static final Hook RESUMED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            return during(JOBS.get(Its.call(self, Its.has(self, DELEGATE, 0) ? DELEGATE : "getDelegate")));
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            goBack(state);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            goBack(state);
        }
    };
    private static final String DELEGATE = "getDelegate$kotlinx_coroutines_core";

    /**
     * `resume(task, delegate, …)` goes on with a coroutine right here, on whatever thread that is. That is how it is
     * without a dispatcher, as in the suspending handlers of Spring.
     */
    private static final Hook UNDISPATCHED = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Call inbound = JOBS.get(args[1]);
            return inbound == null ? null : during(inbound);
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            goBack(state);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            goBack(state);
        }
    };

    private static Object jobIn(Object task) throws IllegalAccessException {
        for (String name : new String[] {"runnable", "callable"}) {
            try {
                Field field = Its.field(task.getClass(), name);
                return field.get(task);
            } catch (NoSuchFieldException error) {
                // It has the other one.
            }
        }
        return null;
    }

    static void addTo(Weaver weaver) {
        String concurrent = "java/util/concurrent/";
        weaver.add(concurrent + "ThreadPoolExecutor", "execute", "(Ljava/lang/Runnable;)", PASSED_ON)
            .addRunner(concurrent + "ThreadPoolExecutor", "runWorker")
            .add(concurrent + "ScheduledThreadPoolExecutor", "delayedExecute", "", PASSED_ON)
            .add("java/util/Timer", "sched", "", PASSED_ON)
            .addRunner("java/util/TimerThread", "mainLoop")
            .add(concurrent + "ForkJoinWorkerThread", "run", "()", FOR_ALL)
            .add("kotlinx/coroutines/scheduling/CoroutineScheduler$Worker", "run", "()", FOR_ALL)
            .add("kotlinx/coroutines/CoroutineDispatcher", "interceptContinuation", "", SUSPENDED)
            .add("kotlinx/coroutines/DispatchedTask", "run", "()", RESUMED)
            .add("kotlinx/coroutines/DispatchedTaskKt", "resume", "Lkotlin/coroutines/Continuation;", UNDISPATCHED)
            .add(concurrent + "ForkJoinTask", "doExec", "()", RUN)
            .add(concurrent + "ForkJoinTask", "fork", "()", new Hook() {
                @Override
                Object before(Object self, Object[] args) {
                    carry(self);
                    return null;
                }
            });
        // Servers have pools of their own.
        for (String pool : new String[] {"org/apache/tomcat/util/threads/ThreadPoolExecutor", "org/eclipse/jetty/util/thread/QueuedThreadPool", "org/jboss/threads/EnhancedQueueExecutor"}) {
            weaver.add(pool, "execute", "(Ljava/lang/Runnable;)", PASSED_ON);
        }
        weaver.addRunner("org/apache/tomcat/util/threads/ThreadPoolExecutor", "runWorker")
            .addRunner("org/eclipse/jetty/util/thread/QueuedThreadPool", "runJob")
            .add("org/jboss/threads/EnhancedQueueExecutor$Task", "run", "()", new Hook() {
                @Override
                Object before(Object self, Object[] args) throws Exception {
                    runs(Its.get(self, "delegate"));
                    return null;
                }
            });
        for (String method : new String[] {"execute", "submit", "invoke"}) weaver.add(concurrent + "ForkJoinPool", method, "", PASSED_ON);
        String netty = "io/netty/";
        weaver.add(netty + "util/concurrent/SingleThreadEventExecutor", "execute", "(Ljava/lang/Runnable;", PASSED_ON)
            .add(netty + "util/concurrent/AbstractScheduledEventExecutor", "schedule", "(Lio/netty/util/concurrent/ScheduledFutureTask;", PASSED_ON)
            .add(netty + "util/concurrent/AbstractEventExecutor", "safeExecute", "", TASK);
        for (String loop : new String[] {"nio/NioEventLoop", "epoll/EpollEventLoop", "kqueue/KQueueEventLoop", "DefaultEventLoop", "SingleThreadIoEventLoop"}) weaver.add(netty + "channel/" + loop, "run", "()", FOR_ALL);
        // What is to happen after something else.
        for (String method : new String[] {"push", "unipush"}) weaver.add(concurrent + "CompletableFuture", method, "", PASSED_ON);
        for (String method : new String[] {"bipush", "orpush"}) {
            weaver.add(concurrent + "CompletableFuture", method, "", new Hook() {
                @Override
                Object before(Object self, Object[] args) {
                    carry(args[1]);
                    return null;
                }
            });
        }
        for (String kind : ("UniApply UniAccept UniRun UniWhenComplete UniHandle UniExceptionally UniComposeExceptionally UniCompose "
            + "BiApply BiAccept BiRun OrApply OrAccept OrRun").split(" ")) {
            weaver.add(concurrent + "CompletableFuture$" + kind, "tryFire", "(I)", RUN);
        }
    }
}
