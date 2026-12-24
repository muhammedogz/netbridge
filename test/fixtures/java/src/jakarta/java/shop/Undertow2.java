package shop;

import io.undertow.Undertow;
import io.undertow.servlet.api.DeploymentInfo;
import io.undertow.servlet.api.DeploymentManager;
import io.undertow.servlet.api.ServletInfo;
import java.net.InetSocketAddress;

final class Undertow2 extends Site {
    @Override
    String[] own() {
        return Servlets.OWN;
    }

    @Override
    int start() throws Exception {
        DeploymentInfo app = new DeploymentInfo().setClassLoader(Undertow2.class.getClassLoader()).setContextPath("/").setDeploymentName("app")
            .addServlet(new ServletInfo("app", Servlets.class).addMapping("/*").setAsyncSupported(true));
        DeploymentManager manager = io.undertow.servlet.Servlets.defaultContainer().addDeployment(app);
        manager.deploy();
        Undertow server = Undertow.builder().addHttpListener(0, "127.0.0.1").setHandler(manager.start()).build();
        server.start();
        return ((InetSocketAddress) server.getListenerInfo().get(0).getAddress()).getPort();
    }
}
