package org.codehaus.plexus.classworlds.launcher;

import java.io.InputStream;
import java.net.URL;
import org.eclipse.aether.Repository;

/** Named like the main class of Maven, which gets libraries, and then may run an app in the same process. */
public final class Launcher {
    private Launcher() {
    }

    public static void main(String[] args) throws Exception {
        Repository.get(System.getenv("ORIGIN") + "/json?by=maven");
        try (InputStream in = new URL(System.getenv("ORIGIN") + "/json?by=app").openStream()) {
            while (in.read() >= 0) continue;
        }
    }
}
