package shop;

import java.util.function.Supplier;

import kotlin.Unit;
import kotlin.coroutines.Continuation;
import kotlin.coroutines.intrinsics.IntrinsicsKt;
import kotlin.coroutines.jvm.internal.SuspendLambda;
import kotlin.jvm.functions.Function2;
import kotlinx.coroutines.BuildersKt;
import kotlinx.coroutines.CoroutineScope;
import kotlinx.coroutines.CoroutineStart;
import kotlinx.coroutines.DelayKt;
import kotlinx.coroutines.Dispatchers;
import kotlinx.coroutines.GlobalScope;
import kotlinx.coroutines.future.FutureKt;

/** What Kotlin makes of `suspend { work.get().also { delay(5) } + work.get() }`. */
final class Coroutine extends SuspendLambda implements Function2<CoroutineScope, Continuation<? super String>, Object> {
    private final Supplier<String> work;
    private String first;

    private Coroutine(Supplier<String> work, Continuation<Object> completion) {
        super(2, completion);
        this.work = work;
    }

    /** Runs it on the threads that all coroutines share. */
    static String of(Supplier<String> work) throws Exception {
        return FutureKt.future(GlobalScope.INSTANCE, Dispatchers.getDefault(), CoroutineStart.DEFAULT, new Coroutine(work, null)).get();
    }

    /** Runs it here, and then on whatever thread it goes on. */
    static String anywhere(Supplier<String> work) throws Exception {
        return FutureKt.future(GlobalScope.INSTANCE, Dispatchers.getUnconfined(), CoroutineStart.DEFAULT, new Coroutine(work, null)).get();
    }

    @Override
    @SuppressWarnings("unchecked")
    public Continuation<Unit> create(Object value, Continuation<?> completion) {
        return (Continuation<Unit>) (Continuation<?>) new Coroutine(work, (Continuation<Object>) completion);
    }

    @Override
    public Object invoke(CoroutineScope scope, Continuation<? super String> completion) {
        return ((Coroutine) (Object) create(scope, completion)).invokeSuspend(Unit.INSTANCE);
    }

    @Override
    protected Object invokeSuspend(Object result) {
        if (first != null) return first + work.get();
        first = work.get();
        Object suspended = IntrinsicsKt.getCOROUTINE_SUSPENDED();
        return DelayKt.delay(5, (Continuation<? super Unit>) (Continuation<?>) this) == suspended ? suspended : first + work.get();
    }
}
