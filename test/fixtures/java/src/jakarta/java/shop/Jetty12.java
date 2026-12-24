package shop;

import org.eclipse.jetty.ee10.servlet.ServletContextHandler;
import org.eclipse.jetty.ee10.servlet.ServletHolder;
import org.eclipse.jetty.server.Server;
import org.eclipse.jetty.server.ServerConnector;

final class Jetty12 extends Site {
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
