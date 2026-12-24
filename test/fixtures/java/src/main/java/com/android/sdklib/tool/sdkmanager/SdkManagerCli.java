package com.android.sdklib.tool.sdkmanager;

import org.eclipse.aether.Repository;

/** Named like what Flutter and React Native get the parts of the Android SDK with. */
public final class SdkManagerCli {
    private SdkManagerCli() {
    }

    public static void main(String[] args) throws Exception {
        Repository.get(System.getenv("ORIGIN") + "/json?by=sdkmanager");
    }
}
