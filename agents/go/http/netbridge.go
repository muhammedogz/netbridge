// netbridge: the calls that go through a Transport, and the requests that a
// Server gets. src/go-overlay.ts adds this file to net/http, with the lines in
// roundtrip.go and server.go that call it.

package http

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http/httptrace"
	"net/http/netbridge"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
)

// nbInside is in the context of a call that is being told of, with the *NetbridgeCall: a Transport can hand it on to another one.
type nbInside struct{}

func nbHeaders(headers Header) []netbridge.Header {
	list := make([]netbridge.Header, 0, len(headers)+2)
	for name, values := range headers {
		for _, value := range values {
			list = append(list, netbridge.Header{name, value})
		}
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i][0] < list[j][0] })
	return list
}

// ---------------------------------------------------------------------------
// Calls of the app
// ---------------------------------------------------------------------------

// NetbridgeCall is a call on its way through a Transport.
type NetbridgeCall struct {
	*netbridge.Call
	// As the app made it, and as it goes out.
	original, request *Request
	rule              *netbridge.Rule
	// How long the app waits for the headers of the response, if it says so.
	timeout time.Duration

	lock sync.Mutex
	// The headers that went out so far.
	headers []netbridge.Header
	// How much of the body was told. If the call is made once more, its body starts again.
	told int64
}

// nbOriginal is the request of the app for one that goes out in its place. The
// Transport keeps it for CancelRequest, for as long as it can be cancelled.
func nbOriginal(request *Request) *Request {
	if call, _ := request.Context().Value(nbInside{}).(*NetbridgeCall); call != nil && call.request == request {
		return call.original
	}
	return request
}

func nbBegin(t *Transport, request *Request) *NetbridgeCall {
	return NetbridgeBegin(request, t.ResponseHeaderTimeout)
}

// NetbridgeBegin is called with each request that goes out. Returns nil for one that is not to be told of.
func NetbridgeBegin(request *Request, timeout time.Duration) (begun *NetbridgeCall) {
	if !netbridge.On {
		return nil
	}
	defer netbridge.Quiet()
	if !netbridge.IsOn() || request == nil || request.URL == nil || request.Header == nil || request.URL.Host == "" {
		return nil
	}
	if scheme := request.URL.Scheme; scheme != "http" && scheme != "https" || netbridge.IsOwn(request.URL.Host) {
		return nil
	}
	ctx := request.Context()
	if ctx.Value(nbInside{}) != nil {
		return nil
	}
	method, address := request.Method, request.URL.String()
	if method == "" {
		method = "GET"
	}
	call := &NetbridgeCall{original: request, timeout: timeout, rule: netbridge.RuleFor(method, address)}
	call.Call = netbridge.Begin(netbridge.Start{
		Method: method, URL: address, Headers: nbHeaders(request.Header), Stack: netbridge.Here(), Parent: netbridge.InboundIn(ctx), Rule: call.rule,
	})
	ctx = context.WithValue(ctx, nbInside{}, call)
	if !call.IsDiverted() {
		// This tells of the headers that the client adds by itself.
		ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
			GotConn:          func(httptrace.GotConnInfo) { call.newHeaders() },
			WroteHeaderField: call.wroteHeader,
			WroteHeaders:     call.wroteHeaders,
		})
	}
	call.request = request.WithContext(ctx)
	call.watchBody()
	return call
}

// Out is the request in place of that of the app.
func (c *NetbridgeCall) Out() *Request { return c.request }

func (c *NetbridgeCall) newHeaders() {
	defer netbridge.Quiet()
	c.lock.Lock()
	defer c.lock.Unlock()
	c.headers = nil
}

func (c *NetbridgeCall) wroteHeader(name string, values []string) {
	defer netbridge.Quiet()
	c.lock.Lock()
	defer c.lock.Unlock()
	if strings.HasPrefix(name, ":") {
		return // HTTP/2 has the method and the url in there
	}
	for _, value := range values {
		c.headers = append(c.headers, netbridge.Header{name, value})
	}
}

func (c *NetbridgeCall) wroteHeaders() {
	defer netbridge.Quiet()
	c.lock.Lock()
	defer c.lock.Unlock()
	if len(c.headers) > 0 {
		c.Request("", c.headers)
	}
}

// nbInMemory has the length of a body that is there already, and the bytes of it that are passed on, without reading it.
func nbInMemory(body io.Reader) (data []byte, length int, ok bool) {
	switch of := body.(type) {
	case *bytes.Buffer:
		return of.Bytes(), of.Len(), true
	case *bytes.Reader:
		length = of.Len()
		copied := *of
		body = &copied
	case *strings.Reader:
		length = of.Len()
		copied := *of
		body = &copied
	default:
		if inner, ok := unwrapNopCloser(body); ok {
			return nbInMemory(inner)
		}
		return nil, 0, false
	}
	data = make([]byte, min(length, netbridge.BodyLimit))
	n, _ := io.ReadFull(body, data)
	return data[:n], length, true
}

func (c *NetbridgeCall) watchBody() {
	body := c.request.Body
	if body == nil || body == NoBody {
		return
	}
	if data, length, ok := nbInMemory(body); ok {
		c.RequestBody(data, length)
		return
	}
	c.request.Body = &nbRequestBody{ReadCloser: body, call: c}
	if again := c.request.GetBody; again != nil {
		c.request.GetBody = func() (io.ReadCloser, error) {
			body, err := again()
			if err != nil || body == nil || body == NoBody {
				return body, err
			}
			return &nbRequestBody{ReadCloser: body, call: c}, nil
		}
	}
}

type nbRequestBody struct {
	io.ReadCloser
	call *NetbridgeCall
	at   int64
}

func (b *nbRequestBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.told(p, n)
	return n, err
}

func (b *nbRequestBody) told(p []byte, n int) {
	defer netbridge.Quiet()
	b.call.lock.Lock()
	defer b.call.lock.Unlock()
	start := b.at
	b.at += int64(n)
	if b.at > b.call.told {
		piece := p[max(0, b.call.told-start):n]
		b.call.RequestBody(piece, len(piece))
		b.call.told = b.at
	}
}

// Answered has what came of the call, and returns what the app gets.
func (c *NetbridgeCall) Answered(response *Response, err error) (*Response, error) {
	if response != nil && response.Request == c.request {
		response.Request = c.original
	}
	if err == nil && c.rule != nil && c.rule.Action() == "delay" {
		if err = c.hold(); err != nil {
			response.Body.Close()
			response = nil
		}
	}
	c.tell(response, err)
	return response, err
}

func (c *NetbridgeCall) tell(response *Response, err error) {
	defer netbridge.Quiet()
	if err != nil || response == nil {
		reason := "no response"
		if err != nil {
			reason = err.Error()
		}
		c.Fail(reason, nil, nil)
		return
	}
	headers := nbHeaders(response.Header)
	for _, coding := range response.TransferEncoding {
		headers = append(headers, netbridge.Header{"Transfer-Encoding", coding})
	}
	if response.Uncompressed {
		headers = append(headers, netbridge.Header{"Content-Encoding", "gzip"})
	}
	reason := ""
	if response.ProtoMajor < 2 {
		_, reason, _ = strings.Cut(response.Status, " ")
	}
	expected := response.ContentLength
	if response.Uncompressed || expected == 0 {
		expected = -1
	}
	c.Response(response.StatusCode, reason, headers, response.ProtoMajor == 2, response.Uncompressed, expected, response.ProtoMajor == 2 || len(response.Trailer) > 0)
	if _, isTunnel := response.Body.(io.Writer); isTunnel || response.Body == nil || response.Body == NoBody {
		c.End(false, nil, nil)
		return
	}
	response.Body = &nbResponseBody{ReadCloser: response.Body, call: c, response: response}
}

type nbResponseBody struct {
	io.ReadCloser
	call     *NetbridgeCall
	response *Response
}

func (b *nbResponseBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.read(p, n, err)
	return n, err
}

func (b *nbResponseBody) read(p []byte, n int, err error) {
	defer netbridge.Quiet()
	if n > 0 {
		b.call.ResponseBody(p[:n])
	}
	if err == io.EOF {
		b.call.End(false, nbHeaders(b.response.Trailer), nil)
	} else if err != nil {
		b.call.Fail(err.Error(), nil, nil)
	}
}

func (b *nbResponseBody) Close() error {
	err := b.ReadCloser.Close()
	b.closed()
	return err
}

func (b *nbResponseBody) closed() {
	defer netbridge.Quiet()
	b.call.End(true, nil, nil)
}

// ---------------------------------------------------------------------------
// Mock rules
// ---------------------------------------------------------------------------

// hold keeps the answer back, as long as the app has time for that.
func (c *NetbridgeCall) hold() error {
	delay := c.rule.Delay()
	isTooLong := c.timeout > 0 && c.timeout < delay
	if isTooLong {
		delay = c.timeout
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-c.original.Context().Done():
		return nbOver(c.original.Context())
	case <-c.original.Cancel:
		return errRequestCanceled
	}
	if isTooLong {
		return errTimeout
	}
	return nil
}

// IsDiverted says whether the call never gets to the real backend.
func (c *NetbridgeCall) IsDiverted() bool {
	return c.rule != nil && c.rule.Action() != "delay"
}

// Divert has the collector answer, or fails.
func (c *NetbridgeCall) Divert() (*Response, error) {
	if c.rule.Action() == "fail" {
		err := c.hold()
		if err == nil {
			err = &net.OpError{Op: "dial", Net: "tcp", Err: c.rule.Refused()}
		}
		c.request.closeBody()
		return c.Answered(nil, err)
	}
	request := c.request
	request.URL = &url.URL{Scheme: "http", Host: netbridge.Host(), Path: c.rule.Path()}
	if path, err := url.PathUnescape(c.rule.Path()); err == nil {
		request.URL.Path, request.URL.RawPath = path, c.rule.Path()
	}
	request.Host = ""
	request.Header = request.Header.Clone()
	for _, name := range [...]string{"Host", "Origin", "Referer"} {
		request.Header.Del(name)
	}
	request.Header.Set("X-Netbridge-Token", netbridge.Token())
	// Not that of the app, which may have a proxy or connections of its own. And none is kept, nor the goroutines of it.
	transport := &Transport{DialContext: netbridge.Dial, DisableKeepAlives: true, DisableCompression: true, ResponseHeaderTimeout: c.timeout}
	response, err := transport.roundTrip(request)
	if response != nil {
		response.Request = c.original
	}
	return c.Answered(response, err)
}

// ---------------------------------------------------------------------------
// Requests that a server of the app gets
// ---------------------------------------------------------------------------

// NetbridgeRequest is a request while a handler of the app works on it. nil if it is none that is told of.
type NetbridgeRequest struct {
	inbound, before *netbridge.Inbound
	writer          ResponseWriter
	hasReturned     bool
}

// nbAnswer is what the writers of net/http have, for one that has the status and the headers.
type nbAnswer interface {
	NetbridgeAnswer() (status int, headers map[string][]string)
}

// NetbridgeServe is called before a handler of the app.
func NetbridgeServe(writer ResponseWriter, request *Request) (served *NetbridgeRequest) {
	if !netbridge.On {
		return nil
	}
	defer netbridge.Quiet()
	// PRI is how a whole connection of HTTP/2 begins.
	if !netbridge.IsOn() || request.Method == "PRI" || request.URL == nil {
		return nil
	}
	if known, _ := request.Context().Value(netbridge.InboundKey{}).(*netbridge.Inbound); known != nil && known.Request == request {
		return nil
	}
	address := request.RequestURI
	if !request.URL.IsAbs() {
		scheme := "http://"
		if request.TLS != nil {
			scheme = "https://"
		}
		address = scheme + request.Host + address
	}
	inbound := &netbridge.Inbound{Request: request}
	inbound.Call = netbridge.Begin(netbridge.Start{
		Source: "inbound", Method: request.Method, URL: address, Headers: nbHeaders(request.Header), HTTP2: request.ProtoMajor == 2,
	})
	// The handler hasn't seen it yet. This way a goroutine that has been there
	// before the request finds it too, if it gets the context.
	request.ctx = context.WithValue(request.Context(), netbridge.InboundKey{}, inbound)
	return &NetbridgeRequest{inbound: inbound, before: netbridge.Enter(inbound), writer: writer}
}

// NetbridgeHandler is for requests that didn't come from a Server of net/http, which tells of its own.
func NetbridgeHandler(handler Handler) Handler {
	if _, isOurs := handler.(serverHandler); isOurs || !netbridge.On {
		return handler
	}
	return HandlerFunc(func(writer ResponseWriter, request *Request) {
		served := NetbridgeServe(writer, request)
		defer served.End()
		handler.ServeHTTP(writer, request)
		served.Returned()
	})
}

// Returned is called after the handler, unless that panics.
func (r *NetbridgeRequest) Returned() {
	if r != nil {
		r.hasReturned = true
	}
}

// End is called after the handler in any case.
func (r *NetbridgeRequest) End() {
	if r == nil {
		return
	}
	defer netbridge.Quiet()
	netbridge.Enter(r.before)
	// It would keep the whole request.
	r.inbound.Request = nil
	status, headers := 0, map[string][]string(nil)
	if writer, ok := r.writer.(nbAnswer); ok {
		status, headers = writer.NetbridgeAnswer()
	}
	if status == 0 {
		if !r.hasReturned {
			r.inbound.Fail("the handler panicked", nil, nil)
			return
		}
		status = StatusOK
	}
	r.inbound.Response(status, "", nbHeaders(headers), false, false, -1, false)
	r.inbound.End(false, nil, nil)
}

// NetbridgeAnswer has the headers as they were when the app wrote the status. Later it may change them.
func (w *response) NetbridgeAnswer() (int, map[string][]string) {
	if w.cw.header != nil {
		return w.status, w.cw.header
	}
	return w.status, nil
}

func nbListensAt(listener net.Listener) { netbridge.ListensAt(listener) }
