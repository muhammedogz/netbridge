package org.eclipse.aether;

import java.io.InputStream;
import java.net.URL;

/** Named like what gets the libraries for Maven. */
public final class Repository {
    private Repository() {
    }

    public static void get(String url) throws Exception {
        try (InputStream in = new URL(url).openStream()) {
            while (in.read() >= 0) continue;
        }
    }
}
