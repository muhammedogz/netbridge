package netbridge;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Headers as a list of names and values, in the way that they are on the wire. */
final class Headers {
    final List<String[]> list = new ArrayList<String[]>();

    Headers add(String name, Object value) {
        if (name != null && value != null) list.add(new String[] {name, value.toString()});
        return this;
    }

    Headers add(Map<String, ? extends Iterable<String>> headers) {
        for (Map.Entry<String, ? extends Iterable<String>> header : headers.entrySet()) {
            for (String value : header.getValue()) add(header.getKey(), value);
        }
        return this;
    }

    /** The first value of that name. */
    String get(String name) {
        for (String[] header : list) {
            if (header[0].equalsIgnoreCase(name)) return header[1];
        }
        return null;
    }
}
