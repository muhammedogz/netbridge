package netbridge;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/** What a mock rule holds back, for clients that don't wait in a thread. */
final class Later {
    private Later() {
    }

    /** `result`, but not before `delay` milliseconds are over. With one that is over before that it fails. */
    static <T> CompletableFuture<T> hold(CompletableFuture<T> result, int delay, long timeout, Supplier<Throwable> late) {
        boolean isInTime = timeout <= 0 || delay < timeout;
        return result.thenCompose(value -> {
            CompletableFuture<T> held = new CompletableFuture<>();
            CompletableFuture.delayedExecutor(isInTime ? delay : timeout, TimeUnit.MILLISECONDS).execute(() -> {
                if (isInTime) held.complete(value);
                else held.completeExceptionally(late.get());
            });
            return held;
        });
    }
}
