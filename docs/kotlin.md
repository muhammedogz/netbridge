# Kotlin

```bash
npx netbridge -- ./gradlew run
npx netbridge -- ./gradlew bootRun
npx netbridge -- java -jar build/libs/shop.jar
npx netbridge --keep-open -- ./gradlew test
```

Kotlin on the JVM works like [Java](java.md), from Java 8 on and with nothing to add to your project. OkHttp, Retrofit, `HttpURLConnection`, `java.net.http`, Apache HttpClient and grpc-java are in the list, and mock rules apply to all but gRPC.

netbridge follows a request through coroutines: a call after a `delay()` or on another dispatcher still belongs to the request that started it. That works from kotlinx-coroutines 1.3.9 on.

What doesn't work yet:

- Ktor's own engines, CIO and Netty, aren't captured, neither as a client nor as a server.
- Kotlin/Native and Kotlin/JS run without this agent. Kotlin/JS on Node is covered by [the one for Node](node.md).
- The [limits of Java](java.md) apply here too.
