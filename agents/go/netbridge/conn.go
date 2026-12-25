package netbridge

import (
	"context"
	"net"
	"runtime"
	"syscall"
	"time"
)

// quietConn is a connection to the collector. When that is gone, a write to
// any other one has the system send a SIGPIPE, and an app that listens for all
// signals would get it. It has no other methods of a TCPConn, as those write too.
type quietConn struct {
	net.Conn
	raw syscall.RawConn
}

func dial(patience time.Duration) (*quietConn, error) {
	conn, err := net.DialTimeout("tcp", ownHosts[0], patience)
	if err != nil {
		return nil, err
	}
	raw, err := conn.(*net.TCPConn).SyscallConn()
	if err == nil && runtime.GOOS != "linux" {
		// SO_NOSIGPIPE, which other systems have in place of the flag below.
		raw.Control(func(fd uintptr) { syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, 0x1022, 1) })
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	return &quietConn{conn, raw}, nil
}

// Dial is for the Transport of a call that the collector answers.
func Dial(context.Context, string, string) (net.Conn, error) {
	return dial(longPatience)
}

// sendQuietly writes what the system takes now.
func sendQuietly(fd uintptr, data []byte) (n int, err error) {
	flags := 0
	if runtime.GOOS == "linux" {
		flags = 0x4000 // MSG_NOSIGNAL
	}
	for {
		if n, err = syscall.SendmsgN(int(fd), data, nil, nil, flags); err != syscall.EINTR {
			return n, err
		}
	}
}

func (c *quietConn) Write(data []byte) (n int, err error) {
	rawErr := c.raw.Write(func(fd uintptr) bool {
		for n < len(data) && err == nil {
			var some int
			some, err = sendQuietly(fd, data[n:])
			n += max(some, 0)
		}
		if err == syscall.EAGAIN {
			err = nil
			return false // until there is room
		}
		return true
	})
	if err == nil {
		err = rawErr
	}
	return n, err
}
