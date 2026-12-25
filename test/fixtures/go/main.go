// Calls in many ways. Each case prints what the app gets to see, which has to
// be the same with netbridge and without. The cases are in the url, so that the
// test finds the calls of each.
package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"example.com/shop/shop"
)

var origin = os.Getenv("ORIGIN")

func at(name, path string) string {
	sign := "?"
	if strings.Contains(path, "?") {
		sign = "&"
	}
	return origin + path + sign + "case=" + name
}

// What an error says, without what is another one each time.
func said(err error) string {
	var timeout interface{ Timeout() bool }
	return fmt.Sprintf("%T %v timeout=%v eof=%v refused=%v deadline=%v cancelled=%v", err, strings.ReplaceAll(err.Error(), origin, ""),
		errors.As(err, &timeout) && timeout.Timeout(), errors.Is(err, io.EOF), errors.Is(err, syscall.ECONNREFUSED),
		errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled))
}

func show(response *http.Response, err error) string {
	if err != nil {
		return said(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	names := []string{}
	for name := range response.Header {
		if name != "Date" {
			names = append(names, name+"="+strings.Join(response.Header[name], ","))
		}
	}
	sort.Strings(names)
	if len(body) > 200 {
		body = append(body[:10:10], fmt.Sprintf("… %d", len(body))...)
	}
	text := fmt.Sprintf("%s %s length=%d uncompressed=%v %v %v %s", response.Status, response.Proto, response.ContentLength, response.Uncompressed, names, response.TransferEncoding, body)
	if err != nil {
		text += " " + said(err)
	}
	return text + fmt.Sprint(" ", response.Trailer, response.Request.Method, " ", strings.ReplaceAll(response.Request.URL.String(), origin, ""))
}

// A body that is read piece by piece, of a type that net/http doesn't know.
type pieces struct {
	texts  []string
	closed *bool
}

func (p *pieces) Read(into []byte) (int, error) {
	if len(p.texts) == 0 {
		return 0, io.EOF
	}
	n := copy(into, p.texts[0])
	p.texts = p.texts[1:]
	return n, nil
}

func (p *pieces) Close() error {
	*p.closed = true
	return nil
}

type adding struct{ next http.RoundTripper }

func (a adding) RoundTrip(request *http.Request) (*http.Response, error) {
	request = request.Clone(request.Context())
	request.Header.Set("X-Added", "on the way")
	return a.next.RoundTrip(request)
}

var cases = []struct {
	name string
	run  func(name string) string
}{
	{"get", func(name string) string { return show(http.Get(at(name, "/json"))) }},
	{"post", func(name string) string {
		return show(http.Post(at(name, "/echo"), "text/plain", strings.NewReader("hello ü")))
	}},
	{"form", func(name string) string {
		return show(http.PostForm(at(name, "/echo"), url.Values{"a": {"1"}, "b": {"ü"}}))
	}},
	{"stream_up", func(name string) string {
		closed := false
		request, _ := http.NewRequest("PUT", at(name, "/echo"), &pieces{[]string{"one ", "two ", "three"}, &closed})
		return show(http.DefaultClient.Do(request)) + fmt.Sprint(" closed ", closed)
	}},
	{"file_up", func(name string) string {
		file, err := os.CreateTemp("", "nb-go-")
		if err != nil {
			return err.Error()
		}
		defer os.Remove(file.Name())
		file.WriteString("from a file")
		file.Seek(0, 0)
		return show(http.Post(at(name, "/echo"), "text/plain", file))
	}},
	{"big_up", func(name string) string {
		return show(http.Post(at(name, "/echo"), "text/plain", io.LimitReader(endless{}, 300_000)))
	}},
	{"gzip", func(name string) string { return show(http.Get(at(name, "/gzip"))) }},
	{"gzip_by_hand", func(name string) string {
		request, _ := http.NewRequest("GET", at(name, "/gzip"), nil)
		request.Header.Set("Accept-Encoding", "gzip")
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			return said(err)
		}
		defer response.Body.Close()
		body, _ := io.ReadAll(response.Body)
		return fmt.Sprint(response.Header.Get("Content-Encoding"), " ", len(body) > 0)
	}},
	{"head", func(name string) string { return show(http.Head(at(name, "/json"))) }},
	{"not_found", func(name string) string { return show(http.Get(at(name, "/nowhere"))) }},
	{"moved", func(name string) string { return show(http.Get(at(name, "/moved"))) }},
	{"big", func(name string) string { return show(http.Get(at(name, "/big?kb=600"))) }},
	{"byte_by_byte", func(name string) string {
		response, err := http.Get(at(name, "/json"))
		if err != nil {
			return said(err)
		}
		defer response.Body.Close()
		count := 0
		for one := make([]byte, 1); ; count++ {
			if _, err := response.Body.Read(one); err != nil {
				return fmt.Sprint(count, " ", err)
			}
		}
	}},
	{"given_up", func(name string) string {
		response, err := http.Get(at(name, "/slow?times=100"))
		if err != nil {
			return said(err)
		}
		n, err := response.Body.Read(make([]byte, 1))
		return fmt.Sprint(n, err, response.Body.Close())
	}},
	{"refused", func(name string) string { return show(http.Get("http://127.0.0.1:1/?case=" + name)) }},
	{"boom", func(name string) string {
		return strings.ReplaceAll(show(http.Post(at(name, "/boom"), "text/plain", strings.NewReader("x"))), "", "")
	}},
	{"too_slow", func(name string) string {
		client := &http.Client{Timeout: 350 * time.Millisecond}
		return show(client.Get(at(name, "/slow")))
	}},
	{"context_over", func(name string) string {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		request, _ := http.NewRequestWithContext(ctx, "GET", at(name, "/slow"), nil)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			return said(err)
		}
		_, err = io.ReadAll(response.Body)
		return said(err)
	}},
	{"cancel_request", func(name string) string {
		listener, _ := net.Listen("tcp", "127.0.0.1:0")
		defer listener.Close()
		transport := &http.Transport{}
		request, _ := http.NewRequest("GET", "http://"+listener.Addr().String()+"/?case="+name, nil)
		time.AfterFunc(200*time.Millisecond, func() { transport.CancelRequest(request) })
		_, err := transport.RoundTrip(request)
		return said(err)
	}},
	{"cancel_body", func(name string) string {
		over := make(chan bool)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, "x")
			w.(http.Flusher).Flush()
			<-over
		}))
		defer server.Close()
		defer close(over)
		transport := &http.Transport{}
		request, _ := http.NewRequest("GET", server.URL+"/?case="+name, nil)
		response, err := transport.RoundTrip(request)
		if err != nil {
			return said(err)
		}
		defer response.Body.Close()
		time.AfterFunc(100*time.Millisecond, func() { transport.CancelRequest(request) })
		stuck := time.AfterFunc(5*time.Second, func() { over <- true })
		defer stuck.Stop()
		body, err := io.ReadAll(response.Body)
		if err == nil {
			return "read to the end"
		}
		return fmt.Sprint(string(body), " ", said(err))
	}},
	{"large_up", func(name string) string {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			n, _ := io.Copy(io.Discard, r.Body)
			fmt.Fprint(w, n)
		}))
		defer server.Close()
		data := bytes.Repeat([]byte("u"), 32<<20)
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		answer := show(http.Post(server.URL+"/?case="+name, "text/plain", bytes.NewReader(data)))
		runtime.ReadMemStats(&after)
		return fmt.Sprint(strings.ReplaceAll(answer, server.URL, ""), " copied=", after.TotalAlloc-before.TotalAlloc > 16<<20)
	}},
	{"trailers_up", func(name string) string {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			fmt.Fprint(w, string(body), r.Trailer)
		}))
		defer server.Close()
		request, _ := http.NewRequest("POST", server.URL+"/?case="+name, io.MultiReader(strings.NewReader("then")))
		request.Trailer = http.Header{"X-Sum": {"4"}}
		return strings.ReplaceAll(show(http.DefaultClient.Do(request)), server.URL, "")
	}},
	{"continue", func(name string) string {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("no") != "" {
				w.WriteHeader(417)
				return
			}
			io.Copy(w, r.Body)
		}))
		defer server.Close()
		answers := ""
		for _, query := range []string{"", "&no=1"} {
			request, _ := http.NewRequest("POST", server.URL+"/?case="+name+query, strings.NewReader("may I"))
			request.Header.Set("Expect", "100-continue")
			answers += show((&http.Client{Transport: &http.Transport{ExpectContinueTimeout: 10 * time.Second}}).Do(request))
		}
		return strings.ReplaceAll(answers, server.URL, "")
	}},
	{"again", func(name string) string {
		// The second one gets a connection that the server closes, and is made once more on another.
		listener, _ := net.Listen("tcp", "127.0.0.1:0")
		defer listener.Close()
		go func() {
			for count := 0; ; count++ {
				conn, err := listener.Accept()
				if err != nil {
					return
				}
				buffer := bufio.NewReader(conn)
				for i := 0; i < 2-count; i++ {
					request, err := http.ReadRequest(buffer)
					if err != nil {
						break
					}
					io.Copy(io.Discard, request.Body)
					if count == 0 && i == 1 {
						break
					}
					io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
				}
				conn.Close()
			}
		}()
		client := &http.Client{Transport: &http.Transport{}}
		answers := ""
		for i := 0; i < 2; i++ {
			request, _ := http.NewRequest("PUT", "http://"+listener.Addr().String()+"/?case="+name, strings.NewReader("twice"))
			request.Header["Idempotency-Key"] = []string{"1"}
			answers += show(client.Do(request))
		}
		return strings.ReplaceAll(answers, listener.Addr().String(), "")
	}},
	{"body_moves", func(name string) string {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/from" {
				w.Header().Set("Location", "/to?"+r.URL.RawQuery)
				w.WriteHeader(307)
				return
			}
			io.Copy(w, r.Body)
		}))
		defer server.Close()
		return strings.ReplaceAll(show(http.Post(server.URL+"/from?case="+name, "text/plain", strings.NewReader("still here"))), server.URL, "")
	}},
	{"in_init", func(string) string { return fromInit }},
	{"no_url", func(name string) string {
		_, err := http.DefaultTransport.RoundTrip(&http.Request{Header: http.Header{}})
		_, other := http.Get("ftp://nowhere/")
		_, wrong := http.DefaultTransport.RoundTrip(&http.Request{URL: &url.URL{Scheme: "http", Host: "x"}, Header: http.Header{"a b": {"c"}}})
		return fmt.Sprint(err, other, wrong)
	}},
	{"same_request", func(name string) string {
		request, _ := http.NewRequest("GET", at(name, "/json"), nil)
		response, err := http.DefaultTransport.RoundTrip(request)
		if err != nil {
			return said(err)
		}
		defer response.Body.Close()
		_, isWriter := response.Body.(io.Writer)
		return fmt.Sprint(response.Request == request, len(request.Header), isWriter)
	}},
	{"wrapped", func(name string) string {
		return show((&http.Client{Transport: adding{http.DefaultTransport}}).Get(at(name, "/json")))
	}},
	{"traced", func(name string) string {
		var lock sync.Mutex
		seen := []string{}
		see := func(what string) {
			lock.Lock()
			seen = append(seen, what)
			lock.Unlock()
		}
		ctx := httptrace.WithClientTrace(context.Background(), &httptrace.ClientTrace{
			GetConn:              func(string) { see("get") },
			GotConn:              func(httptrace.GotConnInfo) { see("got") },
			WroteHeaderField:     func(key string, _ []string) { see(key) },
			WroteHeaders:         func() { see("headers") },
			GotFirstResponseByte: func() { see("first") },
		})
		request, _ := http.NewRequestWithContext(ctx, "GET", at(name, "/json"), nil)
		return show((&http.Client{Transport: &http.Transport{DisableKeepAlives: true}}).Do(request)) + strings.Join(seen, " ")
	}},
	{"upgrade", func(name string) string {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, buffer, _ := w.(http.Hijacker).Hijack()
			defer conn.Close()
			buffer.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n")
			buffer.Flush()
			line, _ := buffer.ReadString('\n')
			buffer.WriteString("you said " + line)
			buffer.Flush()
		}))
		defer server.Close()
		request, _ := http.NewRequest("GET", server.URL+"/?case="+name, nil)
		request.Header.Set("Connection", "Upgrade")
		request.Header.Set("Upgrade", "echo")
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			return said(err)
		}
		both := response.Body.(io.ReadWriteCloser)
		defer both.Close()
		io.WriteString(both, "hi\n")
		line, err := bufio.NewReader(both).ReadString('\n')
		return fmt.Sprint(response.StatusCode, " ", line, err)
	}},
	{"http2", func(name string) string {
		server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Trailer", "X-After")
			w.WriteHeader(201)
			fmt.Fprintf(w, "%s %s", r.Proto, body)
			w.Header().Set("X-After", "that")
		}))
		server.EnableHTTP2 = true
		server.StartTLS()
		defer server.Close()
		response, err := server.Client().Post(server.URL+"/?case="+name, "text/plain", strings.NewReader("over two"))
		if err != nil {
			return said(err)
		}
		body, err := io.ReadAll(response.Body)
		return fmt.Sprint(response.Status, string(body), err, response.Trailer, response.TLS.NegotiatedProtocol, response.Header["Content-Type"])
	}},
	{"tls_refused", func(name string) string {
		server := httptest.NewUnstartedServer(http.NotFoundHandler())
		server.Config.ErrorLog = log.New(io.Discard, "", 0)
		server.StartTLS()
		defer server.Close()
		_, err := (&http.Client{Transport: &http.Transport{}}).Get(server.URL + "/?case=" + name)
		return fmt.Sprint(strings.Contains(err.Error(), "certificate"))
	}},
	{"broken_reader", func(name string) (said string) {
		return show(http.Post(at(name, "/echo"), "text/plain", io.MultiReader(strings.NewReader("half"), failing{})))
	}},
	{"at_once", func(name string) string {
		var wait sync.WaitGroup
		var lock sync.Mutex
		all := map[string]int{}
		for i := 0; i < 20; i++ {
			wait.Add(1)
			go func() {
				defer wait.Done()
				answer := show(http.Get(at(name, "/json")))
				lock.Lock()
				all[answer]++
				lock.Unlock()
			}()
		}
		wait.Wait()
		return fmt.Sprint(all)
	}},
	{"in_a_package", func(name string) string { return shop.Get(at(name, "/json")) }},
	{"server", serve},
	{"panics", func(name string) string {
		lines := make(chan int, 1)
		server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if what := recover(); what != nil {
					lines <- strings.Count(string(debug.Stack()), "\n")
					panic(what)
				}
			}()
			http.Get(at(name, "/json"))
			panic(http.ErrAbortHandler)
		}))
		server.Start()
		defer server.Close()
		_, err := http.Post(server.URL+"/?case="+name, "text/plain", strings.NewReader("x"))
		return fmt.Sprint(err != nil, " ", <-lines)
	}},
	{"child", func(name string) string {
		out, err := exec.Command(os.Args[0], "get").CombinedOutput()
		return fmt.Sprint(err, " ", strings.ReplaceAll(string(out), origin, ""))
	}},
	{"goroutines", func(name string) string {
		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
		for i := 0; i < 3; i++ {
			show(client.Get(at(name, "/json")))
		}
		http.DefaultClient.CloseIdleConnections()
		for i := 0; i < 100 && runtime.NumGoroutine() > 1; i++ {
			time.Sleep(20 * time.Millisecond)
		}
		return fmt.Sprint(runtime.NumGoroutine())
	}},
	{"never_closed", func(name string) string {
		transport := &http.Transport{}
		for i := 0; i < 2; i++ {
			response, err := (&http.Client{Transport: transport}).Get(at(name, "/json"))
			if err != nil {
				return said(err)
			}
			response.Body.Read(make([]byte, 1))
		}
		return "left"
	}},
}

type endless struct{}

func (endless) Read(into []byte) (int, error) {
	for i := range into {
		into[i] = 'u'
	}
	return len(into), nil
}

type failing struct{}

func (failing) Read([]byte) (int, error) { return 0, errors.New("a bug of the app") }

// Calls that a server makes for its requests: by the handler, by goroutines, and by one that has been there before.
func serve(name string) string {
	jobs := make(chan func())
	go func() {
		for job := range jobs {
			job()
		}
	}()
	defer close(jobs)
	call := func(ctx context.Context, by string) {
		request, _ := http.NewRequestWithContext(ctx, "GET", at(name, "/json?by="+by), nil)
		show(http.DefaultClient.Do(request))
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.URL.Query().Get("id")
		call(context.Background(), "handler"+id)
		done := make(chan bool)
		go func() {
			go func() {
				call(context.Background(), "goroutine"+id)
				done <- true
			}()
		}()
		<-done
		jobs <- func() {
			call(r.Context(), "worker"+id)
			done <- true
		}
		<-done
		w.Header().Set("X-Served", id)
		w.WriteHeader(202)
		io.WriteString(w, "served "+id)
	}))
	defer server.Close()
	answers := []string{}
	for _, id := range []string{"1", "2"} {
		response, err := http.Get(server.URL + "/page?case=" + name + "&id=" + id)
		if err != nil {
			return said(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		answers = append(answers, response.Status+" "+string(body))
	}
	call(context.Background(), "nobody")
	return strings.Join(answers, ", ")
}

// A call before main() has begun.
var fromInit string

func init() {
	if len(os.Args) == 1 {
		fromInit = show(http.Get(at("in_init", "/json")))
	}
}

func main() {
	wanted := os.Args[1:]
	for _, one := range cases {
		if len(wanted) == 0 || strings.Contains(" "+strings.Join(wanted, " ")+" ", " "+one.name+" ") {
			fmt.Println(one.name, "|", one.run(one.name))
		}
	}
}
