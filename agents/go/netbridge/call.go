package netbridge

import (
	"encoding/base64"
	"fmt"
	"math/rand"
	"net"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// message is one line to the collector. docs/agents.md has the fields.
type message struct {
	ID             string    `json:"id,omitempty"`
	Phase          string    `json:"phase,omitempty"`
	TS             float64   `json:"ts,omitempty"`
	Kind           string    `json:"kind,omitempty"`
	Files          []string  `json:"files,omitempty"`
	Port           int       `json:"port,omitempty"`
	PID            int       `json:"pid,omitempty"`
	Client         string    `json:"client,omitempty"`
	Source         string    `json:"source,omitempty"`
	Method         string    `json:"method,omitempty"`
	URL            string    `json:"url,omitempty"`
	Headers        *[]Header `json:"headers,omitempty"`
	Body           *string   `json:"body,omitempty"`
	Size           int       `json:"size,omitempty"`
	Type           string    `json:"type,omitempty"`
	ParentID       string    `json:"parentId,omitempty"`
	Stack          []line    `json:"stack,omitempty"`
	Mocked         string    `json:"mocked,omitempty"`
	MockAction     string    `json:"mockAction,omitempty"`
	HTTP2          bool      `json:"http2,omitempty"`
	RequestStream  bool      `json:"requestStream,omitempty"`
	ResponseStream bool      `json:"responseStream,omitempty"`
	Status         int       `json:"status,omitempty"`
	StatusText     *string   `json:"statusText,omitempty"`
	Decoded        bool      `json:"decoded,omitempty"`
	Cancelled      bool      `json:"cancelled,omitempty"`
	Error          string    `json:"error,omitempty"`
	GRPC           *Outcome  `json:"grpc,omitempty"`
	Trailers       []Header  `json:"trailers,omitempty"`
}

// Header is a name and a value.
type Header [2]string

// Outcome is how a gRPC call ended.
type Outcome struct {
	Code    int    `json:"code"`
	Message string `json:"message,omitempty"`
}

// Start is what a call begins with.
type Start struct {
	Source, Method, URL           string
	Headers                       []Header
	Stack                         *Lines
	Parent                        *Inbound
	Rule                          *Rule
	HTTP2                         bool
	RequestStream, ResponseStream bool
}

const (
	// Between two messages that have nothing but a number of bytes.
	countEvery = 100 * time.Millisecond
	// An app that reads byte by byte: so many are put together, unless the next takes this long.
	fewBytes   = 256
	enough     = 4096
	waitForFew = 20 * time.Millisecond
)

// BodyLimit is how many bytes of each body are passed on. Of the rest only their number is.
var BodyLimit = func() int {
	if limit, err := strconv.Atoi(os.Getenv("NETBRIDGE_BODY_LIMIT")); err == nil && limit >= 0 {
		return limit
	}
	return 256 * 1024
}()

var (
	pid     = os.Getpid()
	prefix  = fmt.Sprintf("%d-%08x-", pid, rand.Uint32())
	counter atomic.Int64
	// The time never jumps, as that of the system does whenever it is set.
	epoch = time.Now()
)

func now() float64 {
	return float64(epoch.UnixMicro()+time.Since(epoch).Microseconds()) / 1000
}

// side is the body of a request or of a response.
type side struct {
	phase string
	// Bytes that may still be passed on, and those that are counted but not told yet.
	room, counted int
	all           int64
	// A few bytes that wait for more.
	few []byte
}

// Call is one call, or a request that a server of the app got. Every method
// sends a message. After the last one they do nothing.
type Call struct {
	ID             string
	lock           sync.Mutex
	sent, received side
	toldAt         time.Time
	isAnswered     bool
	isOver         bool
	// The bytes that the response has, or -1.
	expected int64
	// Trailers can come after them.
	hasMore bool
	timer   *time.Timer
}

// Begin tells of a call that goes out now.
func Begin(start Start) *Call {
	notForCache()
	call := &Call{ID: prefix + strconv.FormatInt(counter.Add(1), 10), expected: -1}
	call.sent = side{phase: "request", room: BodyLimit}
	call.received = side{phase: "body", room: BodyLimit}
	first := &message{
		PID: pid, Source: start.Source, Method: start.Method, URL: start.URL, Headers: listOf(start.Headers), HTTP2: start.HTTP2,
		RequestStream: start.RequestStream, ResponseStream: start.ResponseStream,
	}
	if start.Stack != nil {
		first.Stack = start.Stack.ofApp()
	}
	if start.Parent != nil && start.Parent.Call != nil {
		first.ParentID = start.Parent.ID
	}
	if start.Rule != nil {
		first.Mocked, first.MockAction = start.Rule.ID, start.Rule.Action()
	}
	call.lock.Lock()
	defer call.lock.Unlock()
	call.tell("start", first)
	return call
}

func listOf(headers []Header) *[]Header {
	if headers == nil {
		headers = []Header{}
	}
	return &headers
}

func (c *Call) tell(phase string, what *message) {
	if c.isOver {
		return
	}
	c.toldAt = time.Now()
	what.ID, what.Phase, what.TS = c.ID, phase, now()
	link.send(what)
}

// Request has the headers as they went out, if they are not the ones from the start. The url can be empty.
func (c *Call) Request(url string, headers []Header) {
	c.lock.Lock()
	defer c.lock.Unlock()
	c.tell("request", &message{URL: url, Headers: listOf(headers)})
}

// RequestBody has the next piece of the body, which has `size` bytes. `data` may end at BodyLimit.
func (c *Call) RequestBody(data []byte, size int) {
	c.lock.Lock()
	defer c.lock.Unlock()
	c.piece(&c.sent, data, size)
}

// Response has the status and the headers. `expected` is the length of the body, or -1. `hasMore`: there may be trailers behind it.
func (c *Call) Response(status int, reason string, headers []Header, isHTTP2, isDecoded bool, expected int64, hasMore bool) {
	c.lock.Lock()
	defer c.lock.Unlock()
	c.flush(&c.sent)
	c.isAnswered = true
	c.expected, c.hasMore = expected, hasMore
	c.tell("response", &message{Status: status, StatusText: &reason, Headers: listOf(headers), HTTP2: isHTTP2, Decoded: isDecoded})
}

// IsAnswered says whether there was a response.
func (c *Call) IsAnswered() bool {
	c.lock.Lock()
	defer c.lock.Unlock()
	return c.isAnswered
}

// ResponseBody has the next piece of the body.
func (c *Call) ResponseBody(data []byte) {
	c.lock.Lock()
	defer c.lock.Unlock()
	c.piece(&c.received, data, len(data))
	// Few look for more after the last one.
	if c.isWhole() && !c.hasMore {
		c.finish("end", &message{})
	}
}

// Message has a whole message of gRPC, which counts even if it is empty. nil stands for one of `size` bytes that can't be read.
func (c *Call) Message(isRequest bool, data []byte, size int, typeName string) {
	c.lock.Lock()
	defer c.lock.Unlock()
	from, phase := &c.received, "body"
	if isRequest {
		from, phase = &c.sent, "request"
	}
	part := min(from.room, len(data))
	from.room -= part
	what := &message{Type: typeName}
	if part > 0 || size == 0 {
		what.Body = encoded(data[:part])
	}
	if size > part {
		what.Size = size
	}
	c.tell(phase, what)
}

func (c *Call) isWhole() bool { return c.expected >= 0 && c.received.all >= c.expected }

func encoded(data []byte) *string {
	text := base64.StdEncoding.EncodeToString(data)
	return &text
}

func (c *Call) piece(of *side, data []byte, size int) {
	if c.isOver || size <= 0 {
		return
	}
	of.all += int64(size)
	part := min(of.room, size)
	of.room -= part
	if part == size && size < fewBytes && len(of.few)+size <= enough {
		of.few = append(of.few, data...)
		if c.timer == nil {
			c.timer = time.AfterFunc(waitForFew, c.flushFew)
		}
		return
	}
	c.flush(of)
	size += of.counted
	if part == 0 && time.Since(c.toldAt) < countEvery {
		of.counted = size
		return
	}
	of.counted = 0
	what := &message{}
	if part > 0 {
		what.Body = encoded(data[:part])
	}
	if size != part {
		what.Size = size
	}
	c.tell(of.phase, what)
}

func (c *Call) flush(of *side) {
	if len(of.few) > 0 {
		c.tell(of.phase, &message{Body: encoded(of.few)})
		of.few = of.few[:0]
	}
}

func (c *Call) flushFew() {
	defer Quiet()
	c.lock.Lock()
	defer c.lock.Unlock()
	c.timer = nil
	c.flush(&c.sent)
	c.flush(&c.received)
}

// End is for a response that the app has all of. `isCancelled`: it stopped reading before that.
func (c *Call) End(isCancelled bool, trailers []Header, how *Outcome) {
	c.lock.Lock()
	defer c.lock.Unlock()
	c.finish("end", &message{Cancelled: isCancelled && !c.isWhole(), Trailers: trailers, GRPC: how})
}

// Fail is for a call that got no response, or only a part of it.
func (c *Call) Fail(reason string, trailers []Header, how *Outcome) {
	c.lock.Lock()
	defer c.lock.Unlock()
	if reason == "" {
		reason = "failed"
	}
	c.finish("error", &message{Error: reason, Trailers: trailers, GRPC: how})
}

func (c *Call) finish(phase string, last *message) {
	if c.isOver {
		return
	}
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	c.flush(&c.sent)
	c.flush(&c.received)
	if c.sent.counted > 0 {
		c.tell("request", &message{Size: c.sent.counted})
	}
	last.Size = c.received.counted
	c.tell(phase, last)
	c.isOver = true
}

var ports sync.Map

// Listens tells of a port that a server of the app takes requests on.
func Listens(port int) {
	if _, isKnown := ports.LoadOrStore(port, true); !isKnown && port > 0 {
		link.send(&message{Kind: "listen", PID: pid, Port: port})
	}
}

// ListensAt is Listens for a server that starts with this.
func ListensAt(listener net.Listener) {
	if !On {
		return
	}
	defer Quiet()
	if address, ok := listener.Addr().(*net.TCPAddr); ok && IsOn() {
		Listens(address.Port)
	}
}

var unseen sync.Map

// Unseen tells of a client that the app makes a call with, and whose calls netbridge can't see.
func Unseen(client string) {
	if !On {
		return
	}
	if _, isKnown := unseen.Load(client); isKnown {
		return
	}
	defer Quiet()
	if !IsOn() {
		return
	}
	if _, isKnown := unseen.LoadOrStore(client, true); !isKnown {
		link.send(&message{Kind: "unseen", Client: client})
	}
}

// Types has files that messages of gRPC are described in, each by its name.
// `write` makes a FileDescriptorProto of one that the collector doesn't have yet.
func Types(names []string, write func(name string) []byte) {
	link.sendFiles(names, write)
}
