package main

import (
	"encoding/json"
	"net/http"
	"os"

	"example.com/web/backend"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
)

func main() {
	r := chi.NewRouter()
	r.Use(middleware.Logger)
	r.Get("/page/{id}", func(w http.ResponseWriter, r *http.Request) {
		first := backend.Get("/json?call=first")
		second := make(chan string)
		go func() { second <- backend.Get("/json?call=second") }()
		w.Header().Set("X-Shop", chi.URLParam(r, "id"))
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"first": first, "second": <-second})
	})
	http.ListenAndServe("127.0.0.1:"+os.Getenv("PORT"), r)
}
