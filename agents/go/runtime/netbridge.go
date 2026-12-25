// netbridge: a value that a goroutine has from the one that started it, which
// is the request that a server works on, and what is done when the process
// ends. See net/http/netbridge and src/go-overlay.ts.

package runtime

import "unsafe"

// NetbridgeContext is the value of this goroutine.
func NetbridgeContext() unsafe.Pointer { return getg().netbridge }

// NetbridgeEnter gives this goroutine another one.
func NetbridgeEnter(value unsafe.Pointer) { getg().netbridge = value }

var netbridgeExit struct {
	run  func()
	lock mutex
	// The goroutine that ends the process.
	by     uint64
	hasRun bool
}

// NetbridgeAtExit has something run when the process ends, also by os.Exit.
func NetbridgeAtExit(run func()) { netbridgeExit.run = run }

// netbridgeEnds is called by each goroutine that ends the process, by os.Exit
// or as main returns. The first one does, with its exit code. Without us the
// others would be too late, so they stay here.
func netbridgeEnds() {
	if netbridgeExit.run == nil {
		return
	}
	self := getg().goid
	lock(&netbridgeExit.lock)
	if netbridgeExit.by == 0 {
		netbridgeExit.by = self
	}
	isFirst := netbridgeExit.by == self
	unlock(&netbridgeExit.lock)
	if !isFirst {
		gopark(nil, nil, waitReasonPanicWait, traceBlockForever, 1)
	}
}

// netbridgeEnded is called once the runtime has done what it does at the end.
func netbridgeEnded() {
	if run := netbridgeExit.run; run != nil && !netbridgeExit.hasRun {
		netbridgeExit.hasRun = true
		run()
	}
}
