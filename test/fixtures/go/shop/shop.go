// Package shop has a client in a package of its own.
package shop

import (
	"fmt"
	"net/http"
)

type client struct{ http.Client }

func (c *client) fetch(url string) (*http.Response, error) {
	return c.Get(url) // the line of the call
}

// Get returns the status of an answer.
func Get(url string) string {
	response, err := (&client{}).fetch(url)
	if err != nil {
		return "failed"
	}
	defer response.Body.Close()
	return fmt.Sprint(response.StatusCode)
}
