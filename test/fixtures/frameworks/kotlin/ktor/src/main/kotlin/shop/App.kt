package shop

import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.server.application.Application
import io.ktor.server.response.header
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import kotlinx.coroutines.delay

const val APP = "shop"

/** The test names the engines. */
val client = when (System.getenv("CLIENT")) {
  "java" -> HttpClient(io.ktor.client.engine.java.Java)
  "cio" -> HttpClient(io.ktor.client.engine.cio.CIO)
  "apache5" -> HttpClient(io.ktor.client.engine.apache5.Apache5)
  else -> HttpClient(io.ktor.client.engine.okhttp.OkHttp)
}

fun main(args: Array<String>) = when (System.getenv("SERVER")) {
  "cio" -> io.ktor.server.cio.EngineMain.main(args)
  "tomcat" -> io.ktor.server.tomcat.jakarta.EngineMain.main(args)
  else -> io.ktor.server.netty.EngineMain.main(args)
}

fun Application.shop() {
  val origin = System.getenv("ORIGIN")
  routing {
    get("/checkout") {
      val first = client.get("$origin/json?call=first").bodyAsText() // first
      delay(10)
      val second = client.get("$origin/json?call=second").bodyAsText() // second
      call.response.header("x-app", APP)
      call.respondText("[$first,$second]", ContentType.Application.Json)
    }
  }
}
