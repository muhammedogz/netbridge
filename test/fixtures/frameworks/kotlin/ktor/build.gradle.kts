plugins {
  kotlin("jvm") version "2.5.0"
  application
}

repositories { mavenCentral() }

val ktor = "3.6.3"

dependencies {
  for (engine in listOf("netty", "cio", "tomcat-jakarta")) implementation("io.ktor:ktor-server-$engine:$ktor")
  for (engine in listOf("okhttp", "java", "cio", "apache5")) implementation("io.ktor:ktor-client-$engine:$ktor")
  runtimeOnly("org.slf4j:slf4j-simple:2.0.20")
}

application { mainClass = "shop.AppKt" }
