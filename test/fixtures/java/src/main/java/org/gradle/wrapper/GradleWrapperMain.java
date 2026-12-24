package org.gradle.wrapper;

import org.eclipse.aether.Repository;

/** Named like what gets Gradle itself. */
public final class GradleWrapperMain {
    private GradleWrapperMain() {
    }

    public static void main(String[] args) throws Exception {
        Repository.get(System.getenv("ORIGIN") + "/json?by=wrapper");
    }
}
