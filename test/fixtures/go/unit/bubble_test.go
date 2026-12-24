//go:build go1.25

//go:debug asynctimerchan=0

package unit

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"testing"
	"testing/synctest"
	"time"
)

// In a bubble time stands still while anything waits for the network.
func TestBubble(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ours, theirs := net.Pipe()
		defer ours.Close()
		defer theirs.Close()
		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(context.Context, string, string) (net.Conn, error) { return ours, nil }}}
		go func() {
			http.ReadRequest(bufio.NewReader(theirs))
			time.Sleep(time.Hour)
			io.WriteString(theirs, "HTTP/1.1 204 No Content\r\n\r\n")
		}()
		began := time.Now()
		response, err := client.Get("http://bubble.test/?case=bubble")
		if err != nil || response.StatusCode != 204 || time.Since(began) != time.Hour {
			t.Fatal(response, err, time.Since(began))
		}
	})
}
