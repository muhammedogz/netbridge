package netbridge;

import java.lang.ref.Reference;
import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.util.concurrent.ConcurrentHashMap;

/** Something that belongs to an object of the app or of a library, for as long as that is there. */
class Attached<V> {
    private static final class Key extends WeakReference<Object> {
        private final int hash;

        Key(Object of, ReferenceQueue<Object> queue) {
            super(of, queue);
            hash = System.identityHashCode(of);
        }

        @Override
        public int hashCode() {
            return hash;
        }

        @Override
        public boolean equals(Object other) {
            if (this == other) return true;
            Object own = get();
            return own != null && other instanceof Key && ((Key) other).get() == own;
        }
    }

    private final ConcurrentHashMap<Key, V> values = new ConcurrentHashMap<Key, V>();
    private final ReferenceQueue<Object> gone = new ReferenceQueue<Object>();

    V get(Object of) {
        return of == null || values.isEmpty() ? null : values.get(new Key(of, null));
    }

    void put(Object of, V value) {
        clean();
        if (of != null) values.put(new Key(of, gone), value);
    }

    V remove(Object of) {
        return of == null || values.isEmpty() ? null : values.remove(new Key(of, null));
    }

    /** What belonged to objects that are not there anymore. */
    void clean() {
        for (Reference<?> key; (key = gone.poll()) != null; ) {
            V value = values.remove(key);
            if (value != null) dropped(value);
        }
    }

    void dropped(V value) {
    }
}
