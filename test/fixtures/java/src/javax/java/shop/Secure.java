package shop;

import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.nio.file.Files;
import java.net.URL;
import java.security.KeyStore;
import java.util.logging.Level;
import java.util.logging.Logger;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import org.apache.catalina.Context;
import org.apache.catalina.connector.Connector;
import org.apache.catalina.startup.Tomcat;
import org.apache.coyote.http2.Http2Protocol;
import org.apache.http.client.methods.CloseableHttpResponse;
import org.apache.http.client.methods.HttpGet;
import org.apache.http.impl.client.CloseableHttpClient;
import org.apache.http.impl.client.HttpClients;
import org.apache.http.util.EntityUtils;
import org.apache.tomcat.util.net.SSLHostConfig;
import org.apache.tomcat.util.net.SSLHostConfigCertificate;

/** Calls over TLS, with HTTP/2 where the client has it. The server only has a certificate that it made itself. */
final class Secure {
    private static final Logger LOG = Logger.getLogger("org.apache");
    private static final String PASSWORD = "netbridge";
    /** The build of this fixture has made it. */
    private static final File KEYS = new File(System.getProperty("shop.keys", ""));
    private static String url;

    private Secure() {
    }

    static synchronized String url(String path) throws Exception {
        if (url == null) url = "https://localhost:" + start();
        return url + path;
    }

    private static int start() throws Exception {
        LOG.setLevel(Level.OFF);
        String folder = Files.createTempDirectory("nb-tomcat-").toString();
        Tomcat tomcat = new Tomcat();
        tomcat.setBaseDir(folder);
        Connector connector = new Connector();
        connector.setPort(0);
        connector.setScheme("https");
        connector.setSecure(true);
        connector.setProperty("SSLEnabled", "true");
        connector.addUpgradeProtocol(new Http2Protocol());
        SSLHostConfig host = new SSLHostConfig();
        SSLHostConfigCertificate certificate = new SSLHostConfigCertificate(host, SSLHostConfigCertificate.Type.RSA);
        certificate.setCertificateKeystoreFile(KEYS.getPath());
        certificate.setCertificateKeystorePassword(PASSWORD);
        host.addCertificate(certificate);
        connector.addSslHostConfig(host);
        tomcat.setConnector(connector);
        Context context = tomcat.addContext("", folder);
        Tomcat.addServlet(context, "app", new Servlets()).setAsyncSupported(true);
        context.addServletMappingDecoded("/*", "app");
        tomcat.start();
        return connector.getLocalPort();
    }

    private static TrustManagerFactory trust() throws Exception {
        KeyStore keys = KeyStore.getInstance("PKCS12");
        try (InputStream in = new FileInputStream(KEYS)) {
            keys.load(in, PASSWORD.toCharArray());
        }
        // One with a private key isn't trusted for that alone.
        KeyStore trusted = KeyStore.getInstance("PKCS12");
        trusted.load(null, null);
        trusted.setCertificateEntry("app", keys.getCertificate("app"));
        TrustManagerFactory factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        factory.init(trusted);
        return factory;
    }

    static SSLContext context() throws Exception {
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, trust().getTrustManagers(), null);
        return context;
    }

    private static HttpsURLConnection open(String name) throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(url("/Here?case=" + name)).openConnection();
        connection.setRequestProperty("X-Case", name);
        return connection;
    }

    static Object secureUrl() throws Exception {
        HttpsURLConnection connection = open("secureUrl");
        connection.setSSLSocketFactory(context().getSocketFactory());
        return new Object[] {Work.read(connection), connection.getResponseMessage(), connection.getCipherSuite().startsWith("TLS")};
    }

    /** Through a proxy, which only gets to know where to. */
    static Object secureUrlProxied() throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(url("/Here?case=secureUrlProxied")).openConnection(Forwarder.proxy());
        connection.setRequestProperty("X-Case", "secureUrlProxied");
        connection.setSSLSocketFactory(context().getSocketFactory());
        return Work.read(connection);
    }

    static Object secureUrlUntrusted() throws Exception {
        return open("secureUrlUntrusted").getResponseCode();
    }

    private static okhttp3.Request request(String name) throws Exception {
        return new okhttp3.Request.Builder().url(url("/Here?case=" + name)).header("X-Case", name).build();
    }

    private static okhttp3.OkHttpClient.Builder okHttp() throws Exception {
        return new okhttp3.OkHttpClient.Builder().sslSocketFactory(context().getSocketFactory(), (X509TrustManager) trust().getTrustManagers()[0]);
    }

    static Object secureOkHttpProxied() throws Exception {
        try (okhttp3.Response response = okHttp().proxy(Forwarder.proxy()).build().newCall(request("secureOkHttpProxied")).execute()) {
            return new Object[] {response.protocol(), response.code(), response.body().string()};
        }
    }

    static Object secureOkHttp() throws Exception {
        okhttp3.OkHttpClient client = okHttp().build();
        try (okhttp3.Response response = client.newCall(request("secureOkHttp")).execute()) {
            return new Object[] {response.protocol(), response.code(), response.message(), response.body().string(), response.header("x-server")};
        }
    }

    static Object secureOkHttpUntrusted() throws Exception {
        return new okhttp3.OkHttpClient().newCall(request("secureOkHttpUntrusted")).execute().code();
    }

    static Object secureApache4() throws Exception {
        HttpGet request = new HttpGet(url("/Here?case=secureApache4"));
        request.setHeader("X-Case", "secureApache4");
        try (CloseableHttpClient client = HttpClients.custom().setSSLContext(context()).build(); CloseableHttpResponse response = client.execute(request)) {
            return new Object[] {response.getStatusLine(), EntityUtils.toString(response.getEntity())};
        }
    }

    static Object secureApache4Proxied() throws Exception {
        HttpGet request = new HttpGet(url("/Here?case=secureApache4Proxied"));
        request.setHeader("X-Case", "secureApache4Proxied");
        try (CloseableHttpClient client = HttpClients.custom().setSSLContext(context()).setProxy(new org.apache.http.HttpHost("127.0.0.1", Forwarder.port())).build();
            CloseableHttpResponse response = client.execute(request)) {
            return new Object[] {response.getStatusLine(), EntityUtils.toString(response.getEntity())};
        }
    }

    static Object secureApache4Untrusted() throws Exception {
        try (CloseableHttpClient client = HttpClients.createDefault(); CloseableHttpResponse response = client.execute(new HttpGet(url("/Here?case=secureApache4Untrusted")))) {
            return response.getStatusLine();
        }
    }

    static Object secureApache5() throws Exception {
        return apache5("secureApache5", null);
    }

    static Object secureApache5Proxied() throws Exception {
        return apache5("secureApache5Proxied", new org.apache.hc.core5.http.HttpHost("127.0.0.1", Forwarder.port()));
    }

    private static Object apache5(String name, org.apache.hc.core5.http.HttpHost proxy) throws Exception {
        org.apache.hc.client5.http.classic.methods.HttpGet request = new org.apache.hc.client5.http.classic.methods.HttpGet(url("/Here?case=" + name));
        request.setHeader("X-Case", name);
        org.apache.hc.client5.http.io.HttpClientConnectionManager connections = org.apache.hc.client5.http.impl.io.PoolingHttpClientConnectionManagerBuilder.create()
            .setTlsSocketStrategy(new org.apache.hc.client5.http.ssl.DefaultClientTlsStrategy(context())).build();
        try (org.apache.hc.client5.http.impl.classic.CloseableHttpClient client = org.apache.hc.client5.http.impl.classic.HttpClients.custom().setConnectionManager(connections).setProxy(proxy).build()) {
            return client.execute(request, (response) -> new Object[] {response.getCode(), org.apache.hc.core5.http.io.entity.EntityUtils.toString(response.getEntity())});
        }
    }
}
