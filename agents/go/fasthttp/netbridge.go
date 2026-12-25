// netbridge: the requests that a server of fasthttp gets, which Fiber is built
// on. src/go-overlay.ts adds this file to github.com/valyala/fasthttp.

package fasthttp

import (
	"net"
	"net/http/netbridge"
	"strings"
)

// The calls of its client netbridge can't see.
func nbCalls() { netbridge.Unseen("fasthttp's client") }

func nbListensAt(listener net.Listener) { netbridge.ListensAt(listener) }

type nbRequest struct{ inbound, before *netbridge.Inbound }

func nbServe(ctx *RequestCtx) (served *nbRequest) {
	if !netbridge.On {
		return nil
	}
	defer netbridge.Quiet()
	if !netbridge.IsOn() {
		return nil
	}
	header := &ctx.Request.Header
	headers := []netbridge.Header{}
	host := ""
	for _, line := range strings.Split(string(header.RawHeaders()), "\n") {
		if name, value, ok := strings.Cut(line, ":"); ok {
			value = strings.TrimSpace(value)
			headers = append(headers, netbridge.Header{name, value})
			if strings.EqualFold(name, "host") {
				host = value
			}
		}
	}
	address := string(header.RequestURI())
	if strings.HasPrefix(address, "/") {
		scheme := "http://"
		if ctx.IsTLS() {
			scheme = "https://"
		}
		address = scheme + host + address
	}
	inbound := &netbridge.Inbound{Call: netbridge.Begin(netbridge.Start{
		Source: "inbound", Method: string(header.Method()), URL: address, Headers: headers,
	})}
	return &nbRequest{inbound, netbridge.Enter(inbound)}
}

func (r *nbRequest) end(ctx *RequestCtx) {
	if r == nil {
		return
	}
	defer netbridge.Quiet()
	netbridge.Enter(r.before)
	headers := []netbridge.Header{{"content-type", string(ctx.Response.Header.ContentType())}}
	r.inbound.Response(ctx.Response.StatusCode(), "", headers, false, false, -1, false)
	r.inbound.End(false, nil, nil)
}
