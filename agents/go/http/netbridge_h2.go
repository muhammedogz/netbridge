//go:build !nethttpomithttp2

package http

// NetbridgeAnswer: see netbridge.go. This is for the HTTP/2 that net/http has in a file of its own, up to Go 1.26.
func (w *http2responseWriter) NetbridgeAnswer() (int, map[string][]string) {
	if w.rws == nil {
		return 0, nil
	}
	return w.rws.status, w.rws.snapHeader
}
