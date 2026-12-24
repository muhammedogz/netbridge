package netbridge;

import java.lang.reflect.Field;

/**
 * Which request the app's server is handling here. A new thread goes on with that of the one that made it. A job for a
 * pool has it attached, and stays the object that it is: the app may compare it, or look for it in the queue.
 */
final class Context {
    private static final InheritableThreadLocal<Call> INBOUND = new InheritableThreadLocal<Call>();
    private static final Attached<Call> JOBS = new Attached<Call>();

    private Context() {
    }

    static Call inbound() {
        return INBOUND.get();
    }

    /** Returns the one that was there before. */
    static Call enter(Call inbound) {
        Call before = INBOUND.get();
        if (before != inbound) INBOUND.set(inbound);
        return before;
    }

    static void carry(Object job) {
        Call inbound = INBOUND.get();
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
            if (inbound == null) return null;
            Call before = enter(inbound);
            return before == null ? NOBODY : before;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            if (state != null) enter(state == NOBODY ? null : (Call) state);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            after(state, self, args, null);
        }
    };
    private static final Object NOBODY = new Object();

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
            // It is there for all that follow, and not only for the request that it was made for.
            .add(concurrent + "ForkJoinWorkerThread", "run", "()", new Hook() {
                @Override
                Object before(Object self, Object[] args) {
                    enter(null);
                    return null;
                }
            })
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
