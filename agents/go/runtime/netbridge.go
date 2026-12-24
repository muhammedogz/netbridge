// netbridge: a value that a goroutine has from the one that started it. It is
// the request that a server works on, see net/http/netbridge.

package runtime

import "unsafe"

// NetbridgeContext is the value of this goroutine.
func NetbridgeContext() unsafe.Pointer { return getg().netbridge }

// NetbridgeEnter gives this goroutine another one.
func NetbridgeEnter(value unsafe.Pointer) { getg().netbridge = value }
