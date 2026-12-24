package http2

// NetbridgeAnswer has the status and the headers of a response, for net/http/netbridge.go.
func (w *responseWriter) NetbridgeAnswer() (int, map[string][]string) {
	if w.rws == nil {
		return 0, nil
	}
	return w.rws.status, w.rws.snapHeader
}
