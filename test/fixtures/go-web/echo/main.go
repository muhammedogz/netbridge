package main

import (
	"net/http"
	"os"

	"example.com/web/backend"
	"github.com/labstack/echo/v5"
	"github.com/labstack/echo/v5/middleware"
)

func main() {
	e := echo.New()
	e.Use(middleware.Recover())
	e.GET("/page/:id", func(c *echo.Context) error {
		first := backend.Get("/json?call=first")
		second := make(chan string)
		go func() { second <- backend.Get("/json?call=second") }()
		c.Response().Header().Set("X-Shop", c.Param("id"))
		return c.JSON(http.StatusOK, map[string]string{"first": first, "second": <-second})
	})
	if err := e.Start("127.0.0.1:" + os.Getenv("PORT")); err != nil {
		e.Logger.Error("failed to start server", "error", err)
	}
}
