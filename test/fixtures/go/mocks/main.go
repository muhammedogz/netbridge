// Calls that mock rules are for. The rules are in test/go.test.mjs.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"syscall"
	"time"
)

func main() {
	show := func(name string, client *http.Client, request *http.Request) {
		began := time.Now()
		response, err := client.Do(request)
		// In tenths of a second. The timer of the collector can be early by a millisecond.
		took := (time.Since(began).Milliseconds() + 5) / 100
		if err != nil {
			var timeout interface{ Timeout() bool }
			fmt.Println(name, "|", err, errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout(), took)
			return
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		fmt.Println(name, "|", response.Status, response.Header.Get("X-From"), string(body), err, response.Request.URL, response.Request == request, took)
	}
	post := func(url string, body io.Reader) *http.Request {
		request, err := http.NewRequest("POST", url, body)
		if err != nil {
			panic(err)
		}
		request.Header.Set("Referer", "http://shop.test/")
		return request
	}
	plain := &http.Client{}
	show("answered", plain, post("http://shop.test/orders", strings.NewReader("two shoes")))
	show("streamed", plain, post("https://shop.test/orders", io.MultiReader(strings.NewReader("two "), strings.NewReader("shoes"))))
	show("moved", plain, post("http://shop.test/moved", nil))
	show("down", plain, post("http://shop.test/down", strings.NewReader("x")))
	show("slow", plain, post(os.Getenv("ORIGIN")+"/echo?slow", strings.NewReader("x")))
	show("slow for the client", &http.Client{Timeout: 100 * time.Millisecond}, post(os.Getenv("ORIGIN")+"/echo?slow", strings.NewReader("x")))
	show("slow for the transport", &http.Client{Transport: &http.Transport{ResponseHeaderTimeout: 100 * time.Millisecond}}, post(os.Getenv("ORIGIN")+"/echo?slow", strings.NewReader("x")))
	show("slow answer", plain, post("http://shop.test/slow", nil))
	ctx, cancel := context.WithCancelCause(context.Background())
	time.AfterFunc(100*time.Millisecond, func() { cancel(errors.New("the user left")) })
	show("slow for the user", plain, post(os.Getenv("ORIGIN")+"/echo?slow", strings.NewReader("x")).WithContext(ctx))
	show("not mocked", plain, post(os.Getenv("ORIGIN")+"/echo?real", strings.NewReader("x")))
	// The API of netbridge, which is neither shown nor mocked.
	response, err := http.Get("http://127.0.0.1:" + os.Getenv("NETBRIDGE_PORT") + "/api/requests")
	fmt.Println("own", response != nil && response.StatusCode == 200, err)
}
