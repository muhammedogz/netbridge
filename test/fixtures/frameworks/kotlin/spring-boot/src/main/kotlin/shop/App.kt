package shop

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.runApplication
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.client.RestClient

const val APP = "shop"

@SpringBootApplication
class App

fun main(args: Array<String>) {
  runApplication<App>(*args)
}

@RestController
class Checkout {
  private val client = RestClient.create(System.getenv("ORIGIN"))

  private fun json(path: String) = client.get().uri(path).retrieve()

  @GetMapping("/checkout")
  suspend fun checkout(): ResponseEntity<String> {
    val first = json("/json?call=first").body(String::class.java) // first
    delay(10)
    val second = withContext(Dispatchers.IO) {
      json("/json?call=second").body(String::class.java) // second
    }
    return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).header("x-app", APP).body("[$first,$second]")
  }
}
