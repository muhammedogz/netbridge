package shop;

import java.io.File;
import java.nio.file.Files;
import java.util.logging.Level;
import java.util.logging.Logger;
import org.apache.catalina.Context;
import org.apache.catalina.Wrapper;
import org.apache.catalina.startup.Tomcat;

final class Tomcat9 extends Site {
    private static final Logger LOG = Logger.getLogger("org.apache");

    @Override
    String[] own() {
        return Servlets.OWN;
    }

    @Override
    int start() throws Exception {
        LOG.setLevel(Level.OFF);
        File folder = Files.createTempDirectory("nb-tomcat-").toFile();
        folder.deleteOnExit();
        Tomcat tomcat = new Tomcat();
        tomcat.setBaseDir(folder.getPath());
        tomcat.setPort(0);
        Context context = tomcat.addContext("", folder.getPath());
        Wrapper servlet = Tomcat.addServlet(context, "app", new Servlets());
        servlet.setAsyncSupported(true);
        context.addServletMappingDecoded("/*", "app");
        tomcat.start();
        return tomcat.getConnector().getLocalPort();
    }
}
