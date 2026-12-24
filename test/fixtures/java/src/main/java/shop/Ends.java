package shop;

import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;

/** Makes a call, and then ends in the way that is asked for. */
public final class Ends {
    private Ends() {
    }

    private static HttpURLConnection to(String path) throws Exception {
        return (HttpURLConnection) new URL(Cases.ORIGIN + path).openConnection();
    }

    private static void call(String path) {
        try {
            Work.read(to(path));
        } catch (Exception error) {
            error.printStackTrace();
        }
    }

    /** The JVM has it with it, and Java 8 has no other way to know. */
    private static String pid() {
        return java.lang.management.ManagementFactory.getRuntimeMXBean().getName().split("@")[0];
    }

    public static void run(String[] args) throws Exception {
        call("/json?before");
        switch (args[0]) {
            case "ByItself":
                return;
            case "WithACode":
                System.exit(5);
            case "ByAnError":
                throw new IllegalStateException("not handled");
            case "ByAnErrorInAThread":
                Thread thread = new Thread(() -> {
                    throw new IllegalStateException("not handled either");
                }, "of the app");
                thread.start();
                thread.join();
                return;
            case "AtOnce":
                Runtime.getRuntime().halt(6);
            case "ByASignal":
                new ProcessBuilder("kill", "-" + args[1], pid()).start().waitFor();
                Thread.sleep(30_000);
                return;
            case "WithCallsAtTheEnd":
                Runtime.getRuntime().addShutdownHook(new Thread(() -> call("/json?at-the-end")));
                Runtime.getRuntime().addShutdownHook(new Thread(() -> {
                    call("/slow?times=2&at-the-very-end");
                }));
                return;
            case "WithAFileToDelete":
                File file = Files.createTempFile("nb-ends", "").toFile();
                file.deleteOnExit();
                return;
            case "WithAThreadThatGoesOn":
                new Thread(() -> {
                    try {
                        Thread.sleep(300);
                    } catch (InterruptedException error) {
                        return;
                    }
                    call("/json?after-main");
                }).start();
                return;
            case "WithACallThatGoesOn":
                InputStream in = to("/slow?goes-on").getInputStream();
                in.read();
                System.exit(0);
            case "WithACallNobodyWaitsFor":
                Thread forgotten = new Thread(() -> call("/slow?forgotten"));
                forgotten.setDaemon(true);
                forgotten.start();
                Thread.sleep(300);
                return;
            default:
                throw new IllegalArgumentException(args[0]);
        }
    }
}
