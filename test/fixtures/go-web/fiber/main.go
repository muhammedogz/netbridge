package main

import (
	"log"
	"os"

	"example.com/web/backend"
	"github.com/gofiber/fiber/v3"
)

func main() {
	app := fiber.New()
	app.Get("/page/:id", func(c fiber.Ctx) error {
		first := backend.Get("/json?call=first")
		second := make(chan string)
		go func() { second <- backend.Get("/json?call=second") }()
		c.Set("X-Shop", c.Params("id"))
		return c.JSON(fiber.Map{"first": first, "second": <-second})
	})
	log.Fatal(app.Listen("127.0.0.1:" + os.Getenv("PORT")))
}
