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

	"weibogroup/internal/weiboclient"
)

type request struct {
	MaxBytes    int                        `json:"maxBytes"`
	Refresh     bool                       `json:"refresh"`
	ID          int                        `json:"id"`
	Op          string                     `json:"op"`
	URL         string                     `json:"url"`
	UID         string                     `json:"uid"`
	Cookies     []weiboclient.StoredCookie `json:"cookies"`
	Timeout     int                        `json:"timeout"`
	Mode        string                     `json:"mode"`
	BrowsePosts *bool                      `json:"browsePosts,omitempty"`
}

type reply struct {
	Expired  bool                        `json:"expired,omitempty"`
	ID       int                         `json:"id"`
	Result   any                         `json:"result,omitempty"`
	Error    string                      `json:"error,omitempty"`
	Revision uint64                      `json:"revision,omitempty"`
	Cookies  *[]weiboclient.StoredCookie `json:"cookies,omitempty"`
}

func serve(s *weiboclient.Session, input io.Reader, output io.Writer) {
	scan := bufio.NewScanner(input)
	scan.Buffer(make([]byte, 4096), 8<<20)
	enc := json.NewEncoder(output)
	var write sync.Mutex
	var workers sync.WaitGroup
	var sent uint64
	writeReply := func(r reply) {
		write.Lock()
		defer write.Unlock()
		if s.UID() != "" {
			rev, list := s.Jar().Snapshot()
			if rev > sent {
				r.Revision = rev
				r.Cookies = &list
				sent = rev
			}
		}
		enc.Encode(r)
	}
	run := func(q request) {
		budget := weiboclient.ClampTimeout(q.Timeout)
		switch q.Op {
		case "next":
			budget = 270 * time.Second
		case "refresh":
			budget = 60 * time.Second
		}
		ctx, cancel := context.WithTimeout(context.Background(), budget)
		defer cancel()
		var result any
		var err error
		switch {
		case s.Expired():
			err = weiboclient.ErrAuth
		case q.Op == "restore" && s.UID() == "" && s.QRID() == "" && weiboclient.DecimalID.MatchString(q.UID):
			result, err = s.Restore(ctx, q.UID, q.Cookies)
		case s.UID() == "" && q.Op == "qr-start":
			result, err = s.QR(ctx, true)
		case s.UID() == "" && q.Op == "qr-check":
			result, err = s.QR(ctx, false)
		case s.UID() != "" && q.Op == "get":
			result, err = s.Get(ctx, q.URL)
		case s.UID() != "" && q.Op == "verify":
			result, err = s.Verify(ctx, s.UID())
		case s.UID() != "" && q.Op == "refresh":
			result, err = s.Refresh(ctx, weiboclient.RefreshOptions{
				Mode:        weiboclient.RefreshMode(q.Mode),
				BrowsePosts: q.BrowsePosts,
			})
		case s.UID() != "" && q.Op == "asset":
			result, err = s.Asset(ctx, q.URL, q.MaxBytes, q.Refresh)
		case s.UID() != "" && q.Op == "next":
			result, err = s.Next(ctx)
		default:
			err = weiboclient.ErrMalformed
		}
		if err == weiboclient.ErrAuth && s.UID() != "" && !s.Expired() {
			if q.Op != "verify" {
				// A rejection by an auxiliary API, refresh attempt, or WebIM is scoped
				// to that operation. Only the primary chat identity can invalidate the account.
				_, probeErr := s.Verify(ctx, s.UID())
				if probeErr == nil {
					err = weiboclient.ErrPermission
				} else {
					err = probeErr
				}
			}
			if err == weiboclient.ErrAuth {
				s.MarkExpired()
			}
		}
		r := reply{ID: q.ID, Result: result, Expired: s.Expired()}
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
		if s.UID() == "" {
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

func main() { serve(weiboclient.NewSession(nil, nil), os.Stdin, os.Stdout) }
