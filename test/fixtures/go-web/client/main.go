// Makes its calls with the client of fasthttp, which netbridge can't see, and one with net/http.
package main

import (
	"fmt"
	"os"

	"example.com/web/backend"
	"github.com/valyala/fasthttp"
)

func main() {
	for _, name := range []string{"first", "second"} {
		code, body, err := fasthttp.Get(nil, os.Getenv("ORIGIN")+"/json?call="+name)
		fmt.Println(code, string(body), err)
	}
	fmt.Println(backend.Get("/json?call=third"))
}
