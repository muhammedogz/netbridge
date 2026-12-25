// Package netbridge tells the collector of netbridge about the HTTP calls of a
// Go program, in the way that docs/agents.md describes. netbridge's `go` adds
// it to the standard library when it builds the app, see src/go-overlay.ts.
//
// One rule goes for everything in here: the app must not notice. Whatever goes
// wrong in this code, a call is made as if it weren't there.
package netbridge

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	// How long connecting may take, and a message waits for the first answer before a goroutine does.
	shortPatience = 300 * time.Millisecond
	// How long a call waits for the first list of rules, and the end of the process for all to be told.
	longPatience = 2 * time.Second
	// How long a call waits for another that is just reading the rules or writing.
	turnPatience = 20 * time.Millisecond
	// Until the next try, once the collector is gone. Twice as long after each that failed.
	firstRetry = time.Second
	maxRetry   = time.Minute
	// Bytes that may wait for a slow collector. Past it messages go without
	// their bodies, past twice that not at all: a tool for debugging must
	// never be the reason why the app runs out of memory.
	maxUnsent = 32 << 20
)

// connection is the connection to the collector: one POST to /ingest that stays
// open, with a line of JSON for each message. The answer to it is the list of
// mock rules, and again that list whenever it changes.
//
// Messages go out as they come, and without a goroutine of its own: a test
// that looks for goroutines which were left behind is not to find one. Only
// while the collector is slow to take in what there is, one writes the rest.
type connection struct {
	// Whoever has it also writes what others put into the queue. A channel, so
	// that nobody waits for it longer than they may.
	lock chan struct{}

	queueLock sync.Mutex
	queue     [][]byte
	// Bytes in the queue and in unsent.
	waiting atomic.Int64

	conn   *quietConn
	unsent []byte
	// Whether the first list of rules has come. Only the collector sends one,
	// and nobody else is told anything. This and the next two are read
	// without the lock, by those who wait for it.
	known     atomic.Bool
	connected atomic.Bool
	// The app doesn't wait for the collector any longer than until then, in nanoseconds since 1970.
	waitUntil atomic.Int64
	retry     time.Duration
	retryAt   time.Time
	received  []byte
	rules     atomic.Pointer[[]Rule]
	// A goroutine waits for the collector to take in more, and has the lock for as long as that is.
	behind atomic.Bool
	// The .proto files that the collector has got over this connection.
	files     map[string]bool
	filesLock sync.Mutex
	// How many connections are gone, and how many were when `files` was new.
	gone, filesSince atomic.Int64
	over             bool
}

var link = &connection{lock: make(chan struct{}, 1), retry: firstRetry}

var announced bool

// errNotYet is what a read or write gets that would have to wait.
var errNotYet = errors.New("netbridge: not yet")

func (l *connection) acquire(patience time.Duration) bool {
	select {
	case l.lock <- struct{}{}:
		return true
	default:
	}
	if patience <= 0 {
		return false
	}
	timer := time.NewTimer(patience)
	defer timer.Stop()
	select {
	case l.lock <- struct{}{}:
		return true
	case <-timer.C:
		return false
	}
}

func (l *connection) release() { <-l.lock }

// send tells the collector something. False if that is one too many.
func (l *connection) send(what *message) bool {
	if waiting := l.waiting.Load(); waiting > maxUnsent {
		if waiting > 2*maxUnsent {
			return false
		}
		if what.Body != nil {
			what.Size = max(what.Size, len(*what.Body)*3/4)
			what.Body = nil
		}
	}
	line, err := json.Marshal(what)
	if err != nil {
		trouble(err)
		return false
	}
	frame := make([]byte, 0, len(line)+16)
	frame = strconv.AppendInt(frame, int64(len(line)+1), 16)
	frame = append(frame, "\r\n"...)
	frame = append(frame, line...)
	frame = append(frame, "\n\r\n"...)
	l.waiting.Add(int64(len(frame)))
	l.queueLock.Lock()
	l.queue = append(l.queue, frame)
	l.queueLock.Unlock()
	l.flush()
	return true
}

func (l *connection) hasQueue() bool {
	l.queueLock.Lock()
	defer l.queueLock.Unlock()
	return len(l.queue) > 0
}

func (l *connection) flush() {
	for l.hasQueue() && l.acquire(0) {
		if l.write() {
			return // a goroutine has the rest, and the lock with it
		}
		l.release()
	}
}

// write writes what the system takes. True if a goroutine has the rest.
func (l *connection) write() (passedOn bool) {
	defer func() {
		if what := recover(); what != nil {
			trouble(what)
			l.disconnect()
			passedOn = false
		}
	}()
	if !l.connected.Load() && !l.connect() {
		l.discard()
		return false
	}
	l.take()
	err := l.meet(min(shortPatience, l.patience()))
	for err == nil && l.take() {
		err = l.writeSome()
	}
	if err == errNotYet {
		l.behind.Store(true)
		go l.writeRest()
		return true
	}
	if err != nil {
		l.disconnect()
	}
	return false
}

func (l *connection) writeRest() {
	defer Quiet()
	defer func() {
		if what := recover(); what != nil {
			trouble(what)
			l.disconnect()
		}
		l.behind.Store(false)
		l.release()
		l.flush()
	}()
	// However long that takes. What comes up in the meantime is in the queue.
	err := l.meet(-1)
	if err == nil {
		err = l.writeAll(time.Time{})
	}
	if err != nil {
		l.disconnect()
	}
}

// take moves the queue to unsent. True if there is anything to write.
func (l *connection) take() bool {
	l.queueLock.Lock()
	for _, frame := range l.queue {
		l.unsent = append(l.unsent, frame...)
	}
	l.queue = l.queue[:0]
	l.queueLock.Unlock()
	if len(l.unsent) == 0 {
		l.waiting.Store(0) // goroutines that count at the same time may have got it wrong
	}
	return len(l.unsent) > 0
}

func (l *connection) wrote(count int) {
	l.unsent = l.unsent[count:]
	if len(l.unsent) == 0 {
		l.unsent = nil
	}
	l.waiting.Add(-int64(count))
}

// writeSome writes what the system takes without waiting.
func (l *connection) writeSome() error {
	var n int
	var err error
	if rawErr := l.conn.raw.Write(func(fd uintptr) bool {
		n, err = sendQuietly(fd, l.unsent)
		return true
	}); rawErr != nil {
		return rawErr
	}
	if n > 0 {
		l.wrote(n)
	}
	if err == syscall.EAGAIN || err == syscall.EINTR {
		return errNotYet
	}
	return err
}

func (l *connection) writeAll(deadline time.Time) error {
	l.conn.SetWriteDeadline(deadline)
	defer l.conn.SetWriteDeadline(time.Time{})
	for l.take() {
		n, err := l.conn.Write(l.unsent)
		l.wrote(n)
		if err != nil {
			return err
		}
	}
	return nil
}

func (l *connection) discard() {
	l.queueLock.Lock()
	l.queue = nil
	l.queueLock.Unlock()
	l.unsent = nil
	l.waiting.Store(0)
}

func (l *connection) connect() bool {
	if l.over || time.Now().Before(l.retryAt) {
		return false
	}
	conn, err := dial(shortPatience)
	if err != nil {
		l.disconnect()
		return false
	}
	conn.SetWriteDeadline(time.Now().Add(shortPatience))
	_, err = conn.Write(head)
	conn.SetWriteDeadline(time.Time{})
	if err != nil {
		conn.Close()
		l.disconnect()
		return false
	}
	l.conn = conn
	l.received = nil
	l.waitUntil.Store(time.Now().Add(longPatience).UnixNano())
	l.connected.Store(true)
	return true
}

var head = []byte("POST /ingest HTTP/1.1\r\n" +
	"host: " + ownHosts[0] + "\r\n" +
	"content-type: application/x-ndjson\r\n" +
	"x-netbridge-token: " + token + "\r\n" +
	// This request lasts as long as the process does.
	"x-netbridge-live: 1\r\n" +
	"x-netbridge-agent: go\r\n" +
	"transfer-encoding: chunked\r\n" +
	// Once it has taken in the last of it, the collector is to close the connection: close() waits for that.
	"connection: close\r\n\r\n")

func (l *connection) disconnect() {
	if l.conn != nil {
		l.conn.Close()
	}
	l.conn = nil
	l.gone.Add(1)
	l.connected.Store(false)
	// Nobody is there who could answer for them.
	l.rules.Store(nil)
	if l.known.Load() {
		l.retry = firstRetry
	}
	l.retryAt = time.Now().Add(l.retry)
	l.retry = min(2*l.retry, maxRetry)
	l.known.Store(false)
	l.discard()
}

// patience is how long the app may still wait for the collector.
func (l *connection) patience() time.Duration {
	return max(0, time.Duration(l.waitUntil.Load()-time.Now().UnixNano()))
}

// meet waits for the first list of rules, if it hasn't come yet. Below 0 is for as long as it takes.
func (l *connection) meet(patience time.Duration) error {
	if l.known.Load() {
		return nil
	}
	if patience == 0 {
		return errNotYet
	}
	deadline := time.Time{}
	if patience > 0 {
		deadline = time.Now().Add(patience)
	}
	l.conn.SetReadDeadline(deadline)
	defer l.conn.SetReadDeadline(time.Time{})
	buf := make([]byte, 4096)
	for {
		n, err := l.conn.Read(buf)
		if found, bad := l.read(buf[:n]); bad != nil {
			return bad
		} else if found {
			break
		}
		if err != nil {
			if errors.Is(err, os.ErrDeadlineExceeded) {
				return errNotYet
			}
			return err
		}
	}
	l.known.Store(true)
	announce()
	return nil
}

// drain takes in what the collector sent, without waiting.
func (l *connection) drain() error {
	buf := make([]byte, 4096)
	for {
		var n int
		var err error
		if rawErr := l.conn.raw.Read(func(fd uintptr) bool {
			n, err = syscall.Read(int(fd), buf)
			return true
		}); rawErr != nil {
			return rawErr
		}
		if err == syscall.EAGAIN || err == syscall.EINTR {
			return nil
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return errors.New("the collector is gone")
		}
		if _, bad := l.read(buf[:n]); bad != nil {
			return bad
		}
	}
}

// read takes in what has come. found is true if it had a list of rules.
func (l *connection) read(data []byte) (found bool, bad error) {
	l.received = append(l.received, data...)
	for {
		end := bytes.IndexByte(l.received, '\n')
		if end < 0 {
			return found, nil
		}
		line := bytes.TrimRight(l.received[:end], "\r")
		l.received = l.received[end+1:]
		if bytes.HasPrefix(line, []byte("[")) {
			var rules []Rule
			if json.Unmarshal(line, &rules) == nil {
				l.rules.Store(&rules)
				found = true
			}
		} else if bytes.HasPrefix(line, []byte("HTTP/")) && !bytes.Contains(line, []byte(" 200 ")) {
			return found, errors.New("that is not the collector")
		}
	}
}

// currentRules are the mock rules as they are now. The first list is waited
// for, by all goroutines that make a call.
func (l *connection) currentRules() []Rule {
	// Rules that were changed before this call have to be in the list, also
	// when another goroutine is about to read them.
	patience := turnPatience
	if l.behind.Load() {
		patience = 0
	}
	if !l.known.Load() {
		patience = longPatience
		if l.connected.Load() {
			patience = l.patience()
		}
	}
	if l.acquire(patience) {
		func() {
			defer l.release()
			defer func() {
				if what := recover(); what != nil {
					trouble(what)
					l.disconnect()
				}
			}()
			if !l.connected.Load() && !l.connect() {
				return
			}
			err := l.meet(l.patience())
			if err == nil {
				err = l.drain()
			}
			if err != nil && err != errNotYet {
				l.disconnect()
			}
		}()
		l.flush()
	}
	if rules := l.rules.Load(); rules != nil {
		return *rules
	}
	return nil
}

// sendFiles sends the .proto files that the collector hasn't got over this connection.
func (l *connection) sendFiles(names []string, write func(name string) []byte) {
	var files []string
	l.filesLock.Lock()
	defer l.filesLock.Unlock()
	if gone := l.gone.Load(); l.files == nil || l.filesSince.Swap(gone) != gone {
		l.files = map[string]bool{}
	}
	for _, name := range names {
		if !l.files[name] {
			if l.files == nil {
			}
			l.files[name] = true
			files = append(files, *encoded(write(name)))
		}
	}
	if files != nil {
		// Under the lock, or a message could get there before its type.
		l.send(&message{Kind: "types", Files: files})
	}
}

// closeAtOnce is for when the system takes all there is to tell. What it has
// gets to the collector also after the process, unless something came in that
// nobody has read. The other goroutines of the app still run, so each
// microsecond in here is one that they don't have without us.
func (l *connection) closeAtOnce() bool {
	if !l.known.Load() || l.drain() != nil {
		return false
	}
	if l.take() && (l.writeSome() != nil || len(l.unsent) > 0) {
		return false
	}
	n, err := 0, error(nil)
	rawErr := l.conn.raw.Write(func(fd uintptr) bool {
		n, err = sendQuietly(fd, lastChunk)
		return true
	})
	return rawErr == nil && err == nil && n == len(lastChunk)
}

var lastChunk = []byte("0\r\n\r\n")

// close is run when the process ends: write what is left, and close without cutting anything off.
func (l *connection) close() {
	defer func() {
		if what := recover(); what != nil {
			trouble(what)
		}
	}()
	until := time.Now().Add(longPatience)
	if !l.acquire(longPatience) {
		return
	}
	defer l.release()
	l.over = true
	if !l.connected.Load() {
		return
	}
	defer l.disconnect()
	if l.closeAtOnce() {
		return
	}
	l.waitUntil.Store(until.UnixNano())
	if l.meet(l.patience()) != nil || l.writeAll(until) != nil {
		return
	}
	l.conn.SetDeadline(until)
	if _, err := l.conn.Write(lastChunk); err != nil {
		return
	}
	buf := make([]byte, 4096)
	for {
		if _, err := l.conn.Read(buf); err != nil {
			return
		}
	}
}

// announce is for a person at a terminal only: a program that runs this one may read what it prints.
func announce() {
	if announced || os.Getenv("NETBRIDGE_QUIET") == "1" {
		return
	}
	// Close enough: a pipe or a file is not a device.
	if info, err := os.Stderr.Stat(); err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return
	}
	announced = true
	fmt.Fprintf(os.Stderr, "[netbridge] capturing HTTP in pid %d \u2192 http://localhost:%d\n", os.Getpid(), port)
}
