package shop

import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.runApplication
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.reactive.function.client.WebClient
import org.springframework.web.reactive.function.client.awaitBody

const val APP = "shop"

@SpringBootApplication
class App

fun main(args: Array<String>) {
  runApplication<App>(*args)
}

@RestController
class Checkout {
  private val client = WebClient.create(System.getenv("ORIGIN"))

  private suspend fun first(): String =
    client.get().uri("/json?call=first").retrieve().awaitBody() // first

  private suspend fun second(): String =
    client.get().uri("/json?call=second").retrieve().awaitBody() // second

  @GetMapping("/checkout")
  suspend fun checkout(): ResponseEntity<String> = coroutineScope {
    val first = first()
    delay(10)
    val second = async { second() }
    ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).header("x-app", APP).body("[$first,${second.await()}]")
  }
}
