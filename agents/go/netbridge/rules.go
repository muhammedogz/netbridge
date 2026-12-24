package netbridge

import (
	"net/url"
	"strings"
	"syscall"
	"time"
)

// Rule is a mock rule. The collector has them, and sends a new list whenever they change. It also knows how to answer for one.
type Rule struct {
	ID       string  `json:"id"`
	Enabled  bool    `json:"enabled"`
	Method   string  `json:"method"`
	URL      string  `json:"url"`
	Exact    bool    `json:"exact"`
	DelayMs  float64 `json:"delayMs"`
	Fail     string  `json:"fail"`
	Response *struct {
		Status int `json:"status"`
	} `json:"response"`
}

// Action is `response` or `fail`, which keep a call from the real backend, or `delay`, which holds the answer back.
func (r *Rule) Action() string {
	switch {
	case r.Fail != "":
		return "fail"
	case r.Response != nil:
		return "response"
	}
	return "delay"
}

// Delay is how long the answer is held back.
func (r *Rule) Delay() time.Duration {
	return time.Duration(r.DelayMs * float64(time.Millisecond))
}

// Host is the collector's, which answers at Path for a rule if it gets the token.
func Host() string  { return ownHosts[0] }
func Token() string { return token }

func (r *Rule) Path() string { return "/__mock/" + url.PathEscape(r.ID) }

// RuleFor is the first rule that applies to a call.
func RuleFor(method, address string) *Rule {
	rules := link.currentRules()
	for i := range rules {
		if rules[i].matches(strings.ToUpper(method), address) {
			return &rules[i]
		}
	}
	return nil
}

func (r *Rule) matches(method, address string) bool {
	if !r.Enabled || r.URL == "" || r.Method != "" && r.Method != method {
		return false
	}
	if r.Exact {
		return address == r.URL
	}
	address = strings.ToLower(address)
	// `*` is for anything, so that what is between two of them can be looked for from left to right.
	parts := strings.Split(strings.ToLower(r.URL), "*")
	if len(parts) == 1 {
		return strings.Contains(address, parts[0])
	}
	rest, ok := strings.CutPrefix(address, parts[0])
	last := len(parts) - 1
	for _, part := range parts[1:last] {
		if ok {
			_, rest, ok = strings.Cut(rest, part)
		}
	}
	return ok && strings.HasSuffix(rest, parts[last])
}

// Refused is the error of a refused connection, with the text of a rule in it.
type Refused struct{ text string }

func (r *Rule) Refused() error { return &Refused{r.Fail} }

func (e *Refused) Error() string { return "connect: connection refused (" + e.text + ")" }
func (e *Refused) Unwrap() error { return syscall.ECONNREFUSED }

// IsOwn says whether a call goes to netbridge itself: the app may read the list of its calls, or change the mock rules.
func IsOwn(host string) bool {
	return host == ownHosts[0] || strings.EqualFold(host, ownHosts[1])
}
