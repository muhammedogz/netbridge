package netbridge;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;

/** An object that stands in for one of the app or of a library, and passes on all that it is asked. Whatever goes wrong in `before` and `after` stays in here. */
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
    public final Object invoke(Object proxy, Method method, Object[] given) throws Throwable {
        if (method.getName().equals("equals") && given.length == 1) return proxy == given[0] || real.equals(given[0]);
        Object[] args = given == null ? new Object[0] : given.clone();
        try {
            before(method, args);
        } catch (Throwable error) {
            Quiet.trouble(error);
            args = given;
        }
        Object result = pass(method, args);
        try {
            return after(method, args, result);
        } catch (Throwable error) {
            Quiet.trouble(error);
            return result;
        }
    }

    /** It may change `args`. */
    void before(Method method, Object[] args) throws Exception {
    }

    /** Returns what is to be the result, which mostly is `result`. */
    Object after(Method method, Object[] args, Object result) throws Exception {
        return result;
    }

    private Object pass(Method method, Object[] args) throws Throwable {
        if (!method.isAccessible()) Its.open(method);
        try {
            return method.invoke(real, args);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }
}
