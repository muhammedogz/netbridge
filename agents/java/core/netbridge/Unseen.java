package netbridge;

import java.util.Collections;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Clients whose calls the agent can't tell about, as they do their own reading and writing in event loops. The
 * collector hears which of them the app uses, once it makes a call with one. Else its list would just stay empty.
 */
final class Unseen extends Hook {
    private static final Set<String> TOLD = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());

    private final String client;

    private Unseen(String client) {
        this.client = client;
    }

    /** What each of them goes through for a call. What is not in one of the versions is no trouble. */
    static void addTo(Weaver weaver) {
        String apache = "Apache's async client", aws = "the AWS SDK's async client", jetty = "Jetty's client", micronaut = "the client of Micronaut";
        // From 1.0 on ReactorNetty has them, and this class is gone.
        add(weaver, "Reactor Netty 0.9 (WebClient)", "reactor/netty/http/client/HttpClientConfiguration", "getAndClean");
        // From 4.0 on Vertx has them. The method was there before, with other parameters.
        weaver.add("io/vertx/core/http/impl/HttpClientImpl", "createRequest", "(Lio/vertx/core/http/HttpMethod;", new Unseen("the client of Vert.x 3"));
        // Up to 4.4 it has the first two, then the last one, which 5 has in the second class.
        add(weaver, micronaut, "io/micronaut/http/client/netty/DefaultHttpClient", "sendRequestThroughChannel", "streamRequestThroughChannel", "sendRawRequest");
        add(weaver, micronaut, "io/micronaut/http/client/netty/NettyHttpClient", "sendRawRequest");
        add(weaver, "the CIO engine of Ktor", "io/ktor/client/engine/cio/CIOEngine", "execute");
        add(weaver, "AsyncHttpClient", "org/asynchttpclient/DefaultAsyncHttpClient", "execute");
        add(weaver, "Armeria", "com/linecorp/armeria/client/HttpClientDelegate", "execute");
        add(weaver, jetty, "org/eclipse/jetty/client/HttpDestination", "send");
        add(weaver, jetty, "org/eclipse/jetty/client/transport/HttpDestination", "send");
        add(weaver, apache, "org/apache/http/impl/nio/client/InternalHttpAsyncClient", "execute");
        add(weaver, apache, "org/apache/http/impl/nio/client/MinimalHttpAsyncClient", "execute");
        add(weaver, apache, "org/apache/hc/client5/http/impl/async/InternalAbstractHttpAsyncClient", "doExecute");
        add(weaver, apache, "org/apache/hc/client5/http/impl/async/AbstractMinimalHttpAsyncClientBase", "doExecute");
        add(weaver, aws, "software/amazon/awssdk/http/nio/netty/NettyNioAsyncHttpClient", "execute");
        add(weaver, aws, "software/amazon/awssdk/http/crt/AwsCrtAsyncHttpClient", "execute");
        add(weaver, "the AWS SDK's CRT client", "software/amazon/awssdk/http/crt/AwsCrtHttpClient", "prepareRequest");
    }

    private static void add(Weaver weaver, String client, String type, String... methods) {
        for (String method : methods) weaver.add(type, method, "", new Unseen(client));
    }

    static void tell(String client) {
        if (!TOLD.contains(client) && !Agent.isForBuild() && TOLD.add(client)) Link.send(new Message().add("kind", "unseen").add("client", client));
    }

    @Override
    Object before(Object self, Object[] args) {
        tell(client);
        return null;
    }
}
