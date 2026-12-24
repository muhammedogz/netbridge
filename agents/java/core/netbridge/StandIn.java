package netbridge;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;

/** An object that stands in for one of the app or of a library, and passes on all that it is asked. */
abstract class StandIn implements InvocationHandler {
    final Object real;

    StandIn(Object real) {
        this.real = real;
    }

    /** `types` are interfaces, and the first is of the library that is to get it. */
    Object as(Class<?>... types) {
        for (Class<?> type : types) {
            if (!type.isInstance(real)) throw new IllegalArgumentException(real + " is no " + type.getName());
        }
        return Proxy.newProxyInstance(types[0].getClassLoader(), types, this);
    }

    /** The one that `object` is a proxy for. */
    static StandIn in(Object object) {
        InvocationHandler handler = object != null && Proxy.isProxyClass(object.getClass()) ? Proxy.getInvocationHandler(object) : null;
        return handler instanceof StandIn ? (StandIn) handler : null;
    }

    @Override
    public final Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
        if (method.getName().equals("equals") && args.length == 1) return proxy == args[0] || real.equals(args[0]);
        return called(method, args == null ? new Object[0] : args);
    }

    abstract Object called(Method method, Object[] args) throws Throwable;

    final Object pass(Method method, Object[] args) throws Throwable {
        if (!method.isAccessible()) Its.open(method);
        try {
            return method.invoke(real, args);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }
}
