// Package backend is what each of the apps asks.
package backend

import (
	"io"
	"net/http"
	"os"
)

// Get returns the body of an answer.
func Get(path string) string {
	response, err := http.Get(os.Getenv("ORIGIN") + path)
	if err != nil {
		return err.Error()
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	return string(body)
}
