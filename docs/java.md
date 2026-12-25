# Java

```bash
npx netbridge ./gradlew bootRun
npx netbridge mvn spring-boot:run
npx netbridge java -jar build/libs/shop.jar
npx netbridge java Import.java
npx netbridge --keep-open ./gradlew test
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

This works from Java 8 on, for Kotlin as well, and you don't add a dependency to your project. A call shows up with its headers, bodies and the lines of your code it came from, as on Node. Mock rules apply too.

netbridge captures calls made with:

- `HttpURLConnection` and `java.net.http.HttpClient`
- OkHttp 3.12 or later, which also covers Retrofit and the SDKs of OpenAI and Anthropic
- Apache HttpClient 4 and 5, which also covers the sync clients of AWS
- grpc-java. See [HTTP/2 and gRPC](grpc.md)

`RestTemplate`, `RestClient`, Feign, Unirest, the Jersey client and the SDKs of Stripe and Google Cloud Storage use one of these.

It groups the calls of a server under the request they were made for. Spring Boot works with Tomcat, Jetty or Undertow, and so do these servers without Spring, the `HttpServer` of the JDK and the servers of grpc-java. netbridge follows a request into thread pools, virtual threads, `CompletableFuture`, `@Async` methods and Kotlin coroutines. The files that Maven and Gradle download for the build aren't in the list.

## With your framework

| Framework | Command |
| --- | --- |
| Spring Boot with Gradle | `npx netbridge ./gradlew bootRun` |
| Spring Boot with Maven | `npx netbridge mvn spring-boot:run` |
| Quarkus | `npx netbridge ./mvnw quarkus:dev` |
| Micronaut | `npx netbridge ./mvnw mn:run` |

- Spring Boot: `RestClient`, `RestTemplate`, `@Async` methods and virtual threads work. With devtools the app stays in the list after a restart. `WebClient` isn't captured.
- Spring Boot with Gradle: it doesn't matter if the daemon of Gradle was there before netbridge.
- Quarkus: its REST client isn't captured, nor are the requests that the app gets, because both are built on Vert.x. Calls through `java.net.http` are in the list, with their lines, but each stands on its own.
- Micronaut: the same, as its HTTP client and its server are built on Netty.

## Limits

A few things don't work, or work differently:

- Calls through clients built on Netty don't show up yet. That is `WebClient`, `AsyncHttpClient`, Vert.x and the async clients of AWS. Neither do those of the Jetty client and of Apache's async client. The requests that a WebFlux app gets don't show up either, so its calls stand on their own. netbridge names a client that it can't see, once your app makes a call with it.
- netbridge gets into Java through `JAVA_TOOL_OPTIONS`, and each JVM prints a line on stderr that starts with `Picked up JAVA_TOOL_OPTIONS`. When npm or another program on Node sets that variable for your app, netbridge adds its option to the new value. In a Makefile or a shell file it can't, and the list stays empty. Write `JAVA_TOOL_OPTIONS="-Xmx1g $JAVA_TOOL_OPTIONS"` there, or `$$JAVA_TOOL_OPTIONS` in a Makefile.
- Native images of GraalVM run without it.
- An app that has a class archive of its own (`-XX:SharedArchiveFile`, `-XX:AOTCache`) starts without the archive, and the JVM prints a warning. With `-XX:AOTMode=on` the JVM doesn't start at all, so leave that option out.
- gRPC messages in another format than protobuf show up without their content, and the metadata that `CallCredentials` add isn't in the list.
- `--overlay` doesn't add its bubble to the pages of a Java server.
