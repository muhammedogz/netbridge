# Java

```bash
npx netbridge ./gradlew bootRun
npx netbridge mvn spring-boot:run
npx netbridge java -jar build/libs/shop.jar
npx netbridge java Import.java
npx netbridge --keep-open ./gradlew test
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

This works from Java 8 on, for Kotlin as well, and you don't add a dependency to your project. A call shows up with its headers, bodies and the lines of your code it came from. Mock rules apply too.

netbridge captures calls made with:

- `HttpURLConnection` and `java.net.http.HttpClient`
- OkHttp 3.12 or later, which also covers Retrofit and the SDKs of OpenAI and Anthropic
- Apache HttpClient 4 and 5, which also covers the sync clients of AWS
- Spring's `WebClient` and the client of Reactor Netty that it uses, from Reactor Netty 1.0 on (Spring Boot 2.4)
- The HTTP client of Vert.x 4 and 5 and its `WebClient`. The REST client of Quarkus is built on it
- The HTTP client of Micronaut from 4.7 on, also behind an interface with `@Client`
- AsyncHttpClient 2 and 3
- The async clients of AWS, which use Netty unless you choose another client
- grpc-java. See [HTTP/2 and gRPC](grpc.md)

`RestTemplate`, `RestClient`, Feign, Unirest, the Jersey client and the SDKs of Stripe and Google Cloud Storage use one of these.

It groups the calls of a server under the request they were made for. Spring Boot works with Tomcat, Jetty, Undertow or Netty, so an app on WebFlux does too. These servers also work without Spring, and so do Vert.x, the `HttpServer` of the JDK and the servers of grpc-java. netbridge follows a request into thread pools, virtual threads, `CompletableFuture`, `@Async` methods, Reactor, the futures and event bus of Vert.x, and Kotlin coroutines. The files that Maven and Gradle download for the build aren't in the list.

## With your framework

| Framework | Command |
| --- | --- |
| Spring Boot with Gradle | `npx netbridge ./gradlew bootRun` |
| Spring Boot with Maven | `npx netbridge mvn spring-boot:run` |
| Quarkus | `npx netbridge ./mvnw quarkus:dev` |
| Micronaut | `npx netbridge ./mvnw mn:run` |

- Spring Boot: `RestClient`, `RestTemplate`, `WebClient`, `@Async` methods and virtual threads work, and so does WebFlux. With devtools the app stays in the list after a restart.
- Spring Boot with Gradle: it doesn't matter if the daemon of Gradle was there before netbridge.
- Quarkus: calls through its REST client are in the list, with the lines of your code, under the request they were made for. So are those through `java.net.http`.
- Micronaut: calls through its own client are in the list, with the lines of your code, under the request they were made for. So are those through `java.net.http`.

## Limits

A few things don't work, or work differently:

- Calls through the Jetty client, Apache's async client and the CRT client of AWS don't show up, also if `WebClient` uses one of these. netbridge names a client that it can't see, once your app makes a call with it.
- Any other client built on Netty is in the list without the lines of your code, and a mock rule can only delay its calls. A call that finds no server isn't there. This goes for Micronaut before 4.7, Vert.x 3 and Reactor Netty 0.9 (Spring Boot 2.2 and 2.3) too.
- A call made with the client of Reactor Netty itself has no lines if something subscribes to it later, on another thread. With `WebClient` it has them.
- Vert.x and Micronaut: calls over HTTP/3 don't show up.
- Vert.x: a mock rule with a response doesn't apply to a request on a connection that your app has opened itself, with `connect()` in Vert.x 5.
- The async clients of AWS: a mock rule with a response doesn't apply to the services that need HTTP/2, such as Kinesis.
- netbridge gets into Java through `JAVA_TOOL_OPTIONS`, and each JVM prints a line on stderr that starts with `Picked up JAVA_TOOL_OPTIONS`. When npm or another program on Node sets that variable for your app, netbridge adds its option to the new value. In a Makefile or a shell file it can't, and the list stays empty. Write `JAVA_TOOL_OPTIONS="-Xmx1g $JAVA_TOOL_OPTIONS"` there, or `$$JAVA_TOOL_OPTIONS` in a Makefile.
- Native images of GraalVM run without it.
- An app that has a class archive of its own (`-XX:SharedArchiveFile`, `-XX:AOTCache`) starts without the archive, and the JVM prints a warning. With `-XX:AOTMode=on` the JVM doesn't start at all, so leave that option out.
- gRPC messages in another format than protobuf show up without their content, and the metadata that `CallCredentials` add isn't in the list.
- `--overlay` doesn't add its bubble to the pages of a Java server.
