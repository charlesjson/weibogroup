package workerconfig

import (
	"context"
	"database/sql"
	"net"
	"sync/atomic"
	"time"
)

// lib/pq passes the context to TCP dial but can still be waiting for startup,
// SSL/authentication or COMMIT protocol bytes after a successful dial. First
// allow its normal out-of-band CancelRequest to release server-side DDL locks.
// If the peer withholds its reply, close the transport independently of it.
const startupCancelGrace = 500 * time.Millisecond

type openingDialer struct {
	net.Dialer
	opening  context.Context
	detached atomic.Bool
}

type openingConn struct {
	net.Conn
	unwatch func() bool
}

func (c *openingConn) Close() error {
	c.unwatch()
	return c.Conn.Close()
}

func (d *openingDialer) DialTimeout(network, address string, timeout time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return d.DialContext(ctx, network, address)
}

func (d *openingDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	if d.detached.Load() {
		return d.Dialer.DialContext(ctx, network, address)
	}
	dial, cancel := context.WithCancel(ctx)
	stopDial := context.AfterFunc(d.opening, cancel)
	c, err := d.Dialer.DialContext(dial, network, address)
	stopDial()
	cancel()
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(d.opening, func() { c.Close() })
	return &openingConn{Conn: c, unwatch: stop}, nil
}

// OpenStartupPool binds cancellation only during archive.Open. Detaching lets
// successful callers keep using a pool after their startup context expires.
func OpenStartupPool(ctx context.Context, dsn, service string) (*sql.DB, func(), error) {
	opening, cancel := context.WithCancel(context.Background())
	stop := context.AfterFunc(ctx, func() { time.AfterFunc(startupCancelGrace, cancel) })
	dialer := &openingDialer{opening: opening}
	db, err := openPool(dsn, service, dialer)
	if err != nil {
		stop()
		cancel()
		return nil, nil, err
	}
	return db, func() { stop(); dialer.detached.Store(true) }, nil
}
