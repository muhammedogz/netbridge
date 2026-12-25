// Prints where Go is, in all the ways that a program can find out.
package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
)

func stack() {
	for _, line := range strings.Split(string(debug.Stack()), "\n") {
		if strings.HasPrefix(line, "\t") {
			fmt.Println(strings.Split(line, " +0x")[0])
		}
	}
}

func main() {
	client := &http.Client{Transport: &http.Transport{Proxy: func(*http.Request) (*url.URL, error) {
		stack()
		return nil, nil
	}}}
	response, err := client.Get(os.Getenv("ORIGIN") + "/json?case=roots")
	if err == nil {
		io.Copy(io.Discard, response.Body)
		response.Body.Close()
	}
	fmt.Println(err, runtime.Version(), runtime.GOROOT(), os.Getenv("GOROOT"), strings.Contains(os.Getenv("PATH"), "/netbridge/go/toolchains/"))
	sort.Slice([]int{2, 1}, func(int, int) bool {
		stack()
		return false
	})
}
