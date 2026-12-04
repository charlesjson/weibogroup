package workerconfig

import (
	"context"
	"database/sql"
	"net"
	"sync"
	"time"
)

type stepDialer struct {
	net.Dialer
	mu    sync.Mutex
	conns map[*stepConn]bool
}
type stepConn struct {
	net.Conn
	owner *stepDialer
}

func (c *stepConn) Close() error {
	c.owner.mu.Lock()
	delete(c.owner.conns, c)
	c.owner.mu.Unlock()
	return c.Conn.Close()
}
func (d *stepDialer) DialTimeout(network, address string, timeout time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return d.DialContext(ctx, network, address)
}
func (d *stepDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	raw, err := d.Dialer.DialContext(ctx, network, address)
	if err != nil {
		return nil, err
	}
	c := &stepConn{raw, d}
	d.mu.Lock()
	d.conns[c] = true
	d.mu.Unlock()
	return c, nil
}

// lib/pq cancellation cannot unblock a peer withholding an already completed
// BEGIN response. After allowing CancelRequest 500ms, close the transport.
// Each caller detaches this watchdog before moving to the next bounded step.
func OpenStepPool(dsn, service string) (*sql.DB, func(context.Context) func(), error) {
	d := &stepDialer{conns: map[*stepConn]bool{}}
	db, err := openPool(dsn, service, d)
	if err != nil {
		return nil, nil, err
	}
	watch := func(ctx context.Context) func() {
		var mu sync.Mutex
		var timer *time.Timer
		stopped := false
		stop := context.AfterFunc(ctx, func() {
			mu.Lock()
			defer mu.Unlock()
			if stopped {
				return
			}
			timer = time.AfterFunc(startupCancelGrace, func() {
				mu.Lock()
				defer mu.Unlock()
				if stopped {
					return
				}
				d.mu.Lock()
				list := []*stepConn{}
				for c := range d.conns {
					list = append(list, c)
				}
				d.mu.Unlock()
				for _, c := range list {
					c.Close()
				}
			})
		})
		return func() {
			stop()
			mu.Lock()
			stopped = true
			if timer != nil {
				timer.Stop()
			}
			mu.Unlock()
		}
	}
	return db, watch, nil
}
