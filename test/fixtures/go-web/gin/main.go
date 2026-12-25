package main

import (
	"net/http"
	"os"

	"example.com/web/backend"
	"github.com/gin-gonic/gin"
)

func main() {
	router := gin.Default()
	router.GET("/page/:id", func(c *gin.Context) {
		first := backend.Get("/json?call=first")
		second := make(chan string)
		go func() { second <- backend.Get("/json?call=second") }()
		c.Header("X-Shop", c.Param("id"))
		c.JSON(http.StatusOK, gin.H{"first": first, "second": <-second})
	})
	router.Run("127.0.0.1:" + os.Getenv("PORT"))
}
