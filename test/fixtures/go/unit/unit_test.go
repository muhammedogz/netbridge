package unit

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

func TestCall(t *testing.T) {
	response, err := http.Get(os.Getenv("ORIGIN") + "/json?case=test")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if body, _ := io.ReadAll(response.Body); len(body) == 0 {
		t.Fatal("no body")
	}
}

func TestServer(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	if response, err := http.Get(server.URL + "/?case=server"); err != nil || response.StatusCode != 404 {
		t.Fatal(response, err)
	}
}
