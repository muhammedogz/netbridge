package netbridge;

import java.lang.reflect.AccessibleObject;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Member;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Methods and fields of libraries, which the agent can't be compiled with: it has to work with every version, and with
 * several of one library at the same time.
 */
final class Its {
    private static final class Members {
        final ConcurrentHashMap<String, Object> found = new ConcurrentHashMap<String, Object>();
    }

    /** With the class, so that an app can unload it. */
    private static final ClassValue<Members> KNOWN = new ClassValue<Members>() {
        @Override
        protected Members computeValue(Class<?> type) {
            return new Members();
        }
    };
    private static final Object NONE = new Object();

    private Its() {
    }

    /** What a method returns that has this name and takes these. */
    static Object call(Object of, String name, Object... args) throws Exception {
        return invoke(methodFor(of, name, args), of, args);
    }

    /** The one that `call` calls. */
    static Method methodFor(Object of, String name, Object... args) throws NoSuchMethodException {
        for (Method method : methods(of.getClass(), name, args.length)) {
            if (takes(method.getParameterTypes(), args)) return method;
        }
        throw new NoSuchMethodException(of.getClass().getName() + "." + name);
    }

    private static boolean takes(Class<?>[] types, Object[] args) {
        for (int i = 0; i < args.length; i++) {
            if (args[i] != null && !types[i].isInstance(args[i]) && !(types[i].isPrimitive() && nameOf(args[i]).startsWith(types[i].getName()))) return false;
        }
        return true;
    }

    /** That of the type which is in there, as in the code: `integer` for an int. */
    private static String nameOf(Object box) {
        return box instanceof Character ? "char" : box.getClass().getSimpleName().toLowerCase(java.util.Locale.ROOT);
    }

    static Object invoke(Method method, Object of, Object... args) throws Exception {
        if (!method.isAccessible()) open(method);
        try {
            return method.invoke(of, args);
        } catch (InvocationTargetException error) {
            if (error.getCause() instanceof Exception) throw (Exception) error.getCause();
            throw error;
        }
    }

    /** An object of a class that a library keeps to itself. */
    static Object create(Class<?> type, Object... args) throws Exception {
        Constructor<?> constructor = constructor(type, args);
        if (constructor == null) throw new NoSuchMethodException(type.getName());
        open(constructor);
        return constructor.newInstance(args);
    }

    static boolean canCreate(Class<?> type, Object... args) {
        return constructor(type, args) != null;
    }

    private static Constructor<?> constructor(Class<?> type, Object[] args) {
        for (Constructor<?> constructor : type.getDeclaredConstructors()) {
            if (constructor.getParameterTypes().length == args.length && takes(constructor.getParameterTypes(), args)) return constructor;
        }
        return null;
    }

    /** Whether it is of the class or interface with that name, in any library. */
    static boolean isA(Object of, String name) {
        for (Class<?> type = of.getClass(); type != null; type = type.getSuperclass()) {
            if (type.getName().equals(name) || isOneOf(type.getInterfaces(), name)) return true;
        }
        return false;
    }

    private static boolean isOneOf(Class<?>[] types, String name) {
        for (Class<?> type : types) {
            if (type.getName().equals(name) || isOneOf(type.getInterfaces(), name)) return true;
        }
        return false;
    }

    static boolean has(Object of, String name, int count) {
        return methods(of.getClass(), name, count).length > 0;
    }

    /** The one with this name and as many parameters. */
    static Method method(Class<?> type, String name, int count) throws NoSuchMethodException {
        Method[] methods = methods(type, name, count);
        if (methods.length == 0) throw new NoSuchMethodException(type.getName() + "." + name);
        return methods[0];
    }

    /** Public ones, or any that the class has if there are none. */
    private static Method[] methods(Class<?> type, String name, int count) {
        Members members = KNOWN.get(type);
        String key = name + "/" + count;
        Object known = members.found.get(key);
        if (known == null) members.found.put(key, known = find(type, name, count));
        return (Method[]) known;
    }

    private static Method[] find(Class<?> type, String name, int count) {
        List<Method> found = pick(type.getMethods(), name, count);
        for (Class<?> one = type; found.isEmpty() && one != null; one = one.getSuperclass()) found = pick(one.getDeclaredMethods(), name, count);
        return found.toArray(new Method[0]);
    }

    private static List<Method> pick(Method[] methods, String name, int count) {
        List<Method> found = new ArrayList<Method>();
        for (Method method : methods) {
            if (!method.getName().equals(name) || method.getParameterTypes().length != count) continue;
            // Of one that a subclass returns something else from there are two. They do the same.
            if (method.isBridge()) found.add(method);
            else found.add(0, method);
        }
        return found;
    }

    /** Public methods of classes that aren't are closed too. */
    static <T extends AccessibleObject & Member> void open(T member) {
        Agent.open(member, member.getDeclaringClass());
    }

    static Object get(Object of, String name) throws Exception {
        return field(of.getClass(), name).get(of);
    }

    static void set(Object of, String name, Object value) throws Exception {
        field(of.getClass(), name).set(of, value);
    }

    static Field field(Class<?> type, String name) throws NoSuchFieldException {
        Members members = KNOWN.get(type);
        String key = "." + name;
        Object known = members.found.get(key);
        for (Class<?> one = type; known == null && one != null; one = one.getSuperclass()) {
            try {
                Field field = one.getDeclaredField(name);
                open(field);
                known = field;
            } catch (NoSuchFieldException error) {
                // One of those above may have it.
            }
        }
        if (known == null) known = NONE;
        members.found.put(key, known);
        if (known == NONE) throw new NoSuchFieldException(type.getName() + "." + name);
        return (Field) known;
    }
}
