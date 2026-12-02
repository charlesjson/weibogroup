// Command collectorapi serves exactly one authenticated account or QR attempt
// over inherited stdin/stdout. It has no listener, log file or credential flags.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"sync"
	"time"
)

type request struct {
	MaxBytes int            `json:"maxBytes"`
	Refresh  bool           `json:"refresh"`
	ID       int            `json:"id"`
	Op       string         `json:"op"`
	URL      string         `json:"url"`
	UID      string         `json:"uid"`
	Cookies  []StoredCookie `json:"cookies"`
	Timeout  int            `json:"timeout"`
}
type reply struct {
	Expired  bool            `json:"expired,omitempty"`
	ID       int             `json:"id"`
	Result   any             `json:"result,omitempty"`
	Error    string          `json:"error,omitempty"`
	Revision uint64          `json:"revision,omitempty"`
	Cookies  *[]StoredCookie `json:"cookies,omitempty"`
}

func serve(s *session, input io.Reader, output io.Writer) {
	scan := bufio.NewScanner(input)
	scan.Buffer(make([]byte, 4096), 8<<20)
	enc := json.NewEncoder(output)
	var write sync.Mutex
	var workers sync.WaitGroup
	var sent uint64
	writeReply := func(r reply) {
		write.Lock()
		defer write.Unlock()
		if s.uid != "" {
			rev, list := s.jar.snapshot()
			if rev > sent {
				r.Revision = rev
				r.Cookies = &list
				sent = rev
			}
		}
		enc.Encode(r)
	}
	run := func(q request) {
		budget := timeout(q.Timeout)
		if q.Op == "next" {
			budget = 210 * time.Second
		}
		ctx, cancel := context.WithTimeout(context.Background(), budget)
		defer cancel()
		var result any
		var err error
		switch {
		case s.expired.Load():
			err = auth
		case q.Op == "restore" && s.uid == "" && s.qrid == "" && decimal.MatchString(q.UID):
			s.jar = newJar(q.Cookies)
			s.client.Jar = s.jar
			result, err = s.verify(ctx, q.UID)
			if err == nil {
				s.uid = q.UID
			}
		case s.uid == "" && q.Op == "qr-start":
			result, err = s.qr(ctx, true)
		case s.uid == "" && q.Op == "qr-check":
			result, err = s.qr(ctx, false)
		case s.uid != "" && q.Op == "get":
			result, err = s.get(ctx, q.URL)
		case s.uid != "" && q.Op == "verify":
			result, err = s.verify(ctx, s.uid)
		case s.uid != "" && q.Op == "asset":
			result, err = s.asset(ctx, q.URL, q.MaxBytes, q.Refresh)
		case s.uid != "" && q.Op == "next":
			result, err = s.next(ctx)
		default:
			err = malformed
		}
		if err == auth && s.uid != "" && !s.expired.Load() {
			if q.Op != "verify" {
				// A rejection by an auxiliary API or WebIM is scoped to that operation.
				// Only the primary chat identity can invalidate the account.
				_, probeErr := s.verify(ctx, s.uid)
				if probeErr == nil {
					err = failure("permission")
				} else {
					err = probeErr
				}
			}
			if err == auth {
				s.expired.Store(true)
			}
		}
		r := reply{ID: q.ID, Result: result, Expired: s.expired.Load()}
		if err != nil {
			r.Error = err.Error()
		}
		writeReply(r)
	}
	for scan.Scan() {
		var q request
		if json.Unmarshal(scan.Bytes(), &q) != nil {
			return
		}
		if s.uid == "" {
			run(q)
			continue
		}
		// The client has one outstanding "next"; all REST calls remain independent.
		workers.Add(1)
		go func() { defer workers.Done(); run(q) }()
	}
	// The parent terminates the child on shutdown, including long WebIM reads.
	workers.Wait()
}
func main() { serve(newSession(nil, nil), os.Stdin, os.Stdout) }
