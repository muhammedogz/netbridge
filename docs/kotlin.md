# Kotlin

```bash
npx netbridge ./gradlew bootRun
npx netbridge ./gradlew run              # Ktor, see the engines below
npx netbridge java -jar build/libs/shop.jar
npx netbridge --keep-open ./gradlew test
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

Kotlin on the JVM works like [Java](java.md), from Java 8 on and with nothing to add to your project. OkHttp, Retrofit, `HttpURLConnection`, `java.net.http`, Apache HttpClient, Spring's `WebClient`, the clients of Vert.x and Micronaut, and grpc-java are in the list, and mock rules apply to all but gRPC.

netbridge follows a request through coroutines: a call after a `delay()` or on another dispatcher still belongs to the request that started it. That works from kotlinx-coroutines 1.3.9 on.

## With your framework

| Framework | Command |
| --- | --- |
| Ktor | `npx netbridge ./gradlew run` |
| Spring Boot | `npx netbridge ./gradlew bootRun` |

With Ktor it depends on the engines that you use:

| Engine | As a client | As a server |
| --- | --- | --- |
| OkHttp | captured | |
| Java | captured | |
| CIO | not captured | not captured |
| Apache5 | not captured | |
| Netty | | captured |
| Tomcat | | captured |

On a server engine that isn't captured, the calls are in the list but each stands on its own. They are grouped under their request on Netty and Tomcat.

Ktor's client makes a call in a coroutine of its own. So the list has the name of the library in place of the line of your code.

## Limits

What doesn't work yet:

- Ktor's client engines CIO and Apache5, and its server engine CIO, aren't captured. When a call goes through one of those clients, netbridge names it above the list.
- Kotlin/Native and Kotlin/JS run without this agent. Kotlin/JS on Node is covered by [the one for Node](node.md).
- The [limits of Java](java.md) apply here too.
