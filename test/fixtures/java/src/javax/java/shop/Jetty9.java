package shop;

import org.eclipse.jetty.server.Server;
import org.eclipse.jetty.server.ServerConnector;
import org.eclipse.jetty.servlet.ServletContextHandler;
import org.eclipse.jetty.servlet.ServletHolder;

final class Jetty9 extends Site {
    @Override
    String[] own() {
        return Servlets.OWN;
    }

    @Override
    int start() throws Exception {
        Server server = new Server(0);
        ServletContextHandler context = new ServletContextHandler();
        ServletHolder servlet = new ServletHolder(new Servlets());
        servlet.setAsyncSupported(true);
        context.addServlet(servlet, "/*");
        server.setHandler(context);
        server.start();
        return ((ServerConnector) server.getConnectors()[0]).getLocalPort();
    }
}
