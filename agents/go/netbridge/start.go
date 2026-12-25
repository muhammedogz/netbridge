package netbridge

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"strconv"
	"unsafe"
)

// A program that was built under netbridge and runs without it does nothing more than read this.
var port, _ = strconv.Atoi(os.Getenv("NETBRIDGE_PORT"))

// On says whether there is a netbridge to tell of the calls.
var On = port > 0 && port < 1<<16

var (
	token    = os.Getenv("NETBRIDGE_TOKEN")
	isDebug  = os.Getenv("NETBRIDGE_DEBUG") != ""
	ownHosts = [...]string{"127.0.0.1:" + strconv.Itoa(port), "localhost:" + strconv.Itoa(port)}
)

func init() {
	if On {
		// What is added first runs last.
		runtime.NetbridgeAtExit(link.close)
	}
}

// Quiet is deferred by all that the app gets into. An error of ours must not be one of the app.
func Quiet() {
	if what := recover(); what != nil {
		trouble(what)
	}
}

func trouble(what any) {
	if isDebug {
		buf := make([]byte, 8192)
		buf = buf[:runtime.Stack(buf, false)]
		fmt.Fprintf(os.Stderr, "[netbridge] error in the Go agent: %v\n%s\n", what, buf)
	}
}

// IsOn is asked for each call and each request.
func IsOn() bool {
	// In a bubble of testing/synctest the time stands still while a goroutine
	// waits for a connection, and the bubble waits for all timers.
	return On && !runtime.NetbridgeInBubble()
}

// notForCache keeps `go test` from taking the result of the last run in place
// of this one, which would make no calls. It looks at the variables that a
// test has read, and the token is another one each time.
func notForCache() {
	os.Getenv("NETBRIDGE_TOKEN")
}

// Inbound is a request that a server of the app is handling. A goroutine has
// it from the one that started it, see src/go-overlay.ts.
type Inbound struct {
	*Call
	// What the server knows it by.
	Request any
}

// Current is the request that this goroutine is working for.
func Current() *Inbound {
	return (*Inbound)(runtime.NetbridgeContext())
}

// Enter has this goroutine work for a request, or for none. Returns the one from before.
func Enter(request *Inbound) *Inbound {
	before := Current()
	runtime.NetbridgeEnter(unsafe.Pointer(request))
	return before
}

// InboundKey is where the context of a request has it, for a goroutine that gets the context and nothing else.
type InboundKey struct{}

// InboundIn is the request that a context belongs to, or else the one of this goroutine.
func InboundIn(ctx context.Context) *Inbound {
	if request, _ := ctx.Value(InboundKey{}).(*Inbound); request != nil {
		return request
	}
	return Current()
}
