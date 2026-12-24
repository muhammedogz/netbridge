package shop;

import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Arrays;
import java.util.Timer;
import java.util.TimerTask;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ForkJoinPool;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RecursiveTask;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

import org.apache.hc.core5.concurrent.DefaultThreadFactory;

/**
 * What a server does for a request, in each way that an app has to hand it on to another thread. All pools are there
 * for all requests, and their threads were made by some other one.
 */
final class Work {
    static final String[] ALL = {"Here", "Thread", "Pool", "Scheduled", "Timer", "ForkJoin", "Fork", "Common", "Chain", "Both", "Streams", "Virtual", "Coroutine", "Unconfined", "Library", "Worker", "None"};

    private static final ExecutorService POOL = Executors.newFixedThreadPool(2);
    private static final ScheduledExecutorService SCHEDULED = Executors.newScheduledThreadPool(1);
    private static final ForkJoinPool FORK_JOIN = new ForkJoinPool(2);
    private static final Timer TIMER = new Timer(true);
    private static ExecutorService virtual;
    private static BlockingQueue<Runnable> worker;

    private Work() {
    }

    /** The url of its call has the name of the case that the request came with. */
    static String of(String what, String name) throws Exception {
        Callable<String> call = () -> call(name);
        switch (what) {
            case "Here":
                return call.call();
            case "Thread":
                String[] got = new String[1];
                Thread thread = new Thread(() -> got[0] = quietly(call));
                thread.start();
                thread.join();
                return got[0];
            case "Pool":
                return POOL.submit(call).get();
            case "Scheduled":
                return SCHEDULED.schedule(call, 5, TimeUnit.MILLISECONDS).get();
            case "Timer":
                CompletableFuture<String> later = new CompletableFuture<>();
                TIMER.schedule(new TimerTask() {
                    @Override
                    public void run() {
                        later.complete(quietly(call));
                    }
                }, 5);
                return later.get();
            case "ForkJoin":
                return FORK_JOIN.submit(call).get();
            case "Fork":
                return FORK_JOIN.invoke(new RecursiveTask<String>() {
                    @Override
                    protected String compute() {
                        RecursiveTask<String> half = new RecursiveTask<String>() {
                            @Override
                            protected String compute() {
                                return quietly(call);
                            }
                        };
                        half.fork();
                        return half.join();
                    }
                });
            case "Common":
                return CompletableFuture.supplyAsync(() -> quietly(call)).get();
            case "Chain":
                return CompletableFuture.supplyAsync(() -> pause("a")).thenApply((a) -> a + quietly(call)).thenComposeAsync((a) -> CompletableFuture.supplyAsync(() -> a + quietly(call), POOL)).get();
            case "Both":
                return CompletableFuture.supplyAsync(() -> pause("a")).thenCombine(CompletableFuture.supplyAsync(() -> pause("b"), POOL), (a, b) -> a + b + quietly(call)).get();
            case "Streams":
                return Arrays.asList(1, 2, 3, 4).parallelStream().map((i) -> quietly(call)).reduce("", String::concat);
            case "Virtual":
                return virtual().submit(call).get();
            case "Coroutine":
                return Coroutine.of(() -> quietly(call));
            case "Unconfined":
                return Coroutine.anywhere(() -> quietly(call));
            case "Library":
                CompletableFuture<String> soon = new CompletableFuture<>();
                new DefaultThreadFactory("library", true).newThread(() -> soon.complete(quietly(call))).start();
                return soon.get();
            case "Worker":
                CompletableFuture<String> done = new CompletableFuture<>();
                worker().add(() -> done.complete(quietly(call)));
                return done.get();
            default:
                return "nothing";
        }
    }

    /** From Java 21 on. */
    private static synchronized ExecutorService virtual() throws Exception {
        try {
            if (virtual == null) virtual = (ExecutorService) Executors.class.getMethod("newVirtualThreadPerTaskExecutor").invoke(null);
            return virtual;
        } catch (NoSuchMethodException error) {
            return POOL;
        }
    }

    /** What the one thread does that a library has made for all, within the first of the requests. */
    private static synchronized BlockingQueue<Runnable> worker() {
        if (worker != null) return worker;
        BlockingQueue<Runnable> jobs = worker = new LinkedBlockingQueue<>();
        new DefaultThreadFactory("worker", true).newThread(() -> {
            try {
                while (true) jobs.take().run();
            } catch (InterruptedException error) {
                throw new IllegalStateException(error);
            }
        }).start();
        return jobs;
    }

    private static String pause(String text) {
        try {
            Thread.sleep(5);
        } catch (InterruptedException error) {
            throw new IllegalStateException(error);
        }
        return text;
    }

    private static String quietly(Callable<String> call) {
        try {
            return call.call();
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    static String call(String name) throws Exception {
        return read((HttpURLConnection) new URL(Cases.url("/terse", "in-" + name)).openConnection());
    }

    static String read(HttpURLConnection connection) throws Exception {
        java.io.InputStream in = connection.getResponseCode() < 400 ? connection.getInputStream() : connection.getErrorStream();
        java.io.ByteArrayOutputStream all = new java.io.ByteArrayOutputStream();
        if (in != null) for (int next; (next = in.read()) >= 0; ) all.write(next);
        return all.toString("UTF-8");
    }
}
