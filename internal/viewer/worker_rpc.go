package viewer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"weibogroup/internal/exporter"
	"weibogroup/internal/semantic"
	pb "weibogroup/rpc"
)

var errWorkerRPCUnavailable = errors.New("worker socket unavailable")

func resolveWorkerSocketPath(analysisSocket string) string {
	raw := strings.TrimSpace(analysisSocket)
	if raw == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(raw), "worker.sock")
}

type workerRPCClient struct {
	socketPath string
	httpClient *http.Client
}

func newWorkerRPCClient(analysisSocket string) *workerRPCClient {
	sock := resolveWorkerSocketPath(analysisSocket)
	if sock == "" {
		return nil
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", sock)
		},
	}
	return &workerRPCClient{
		socketPath: sock,
		httpClient: &http.Client{Transport: transport},
	}
}

func (c *workerRPCClient) Available() bool {
	if c == nil || c.socketPath == "" {
		return false
	}
	_, err := os.Stat(c.socketPath)
	return err == nil
}

func (c *workerRPCClient) doJSON(ctx context.Context, method, path string, payload, out any, timeout time.Duration) error {
	if c == nil || c.socketPath == "" {
		return errWorkerRPCUnavailable
	}
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	var bodyReader io.Reader
	if payload != nil {
		data, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://unix"+path, bodyReader)
	if err != nil {
		return err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED) {
			return fmt.Errorf("%w: %v", errWorkerRPCUnavailable, err)
		}
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		var errBody struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(raw, &errBody)
		if errBody.Error != "" {
			return errors.New(errBody.Error)
		}
		return fmt.Errorf("worker RPC failed (HTTP %d)", resp.StatusCode)
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("worker RPC invalid JSON (HTTP %d): %w", resp.StatusCode, err)
		}
	}
	return nil
}

func (c *workerRPCClient) Health(ctx context.Context) error {
	var out struct {
		OK bool `json:"ok"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/health", nil, &out, 5*time.Second); err != nil {
		return err
	}
	if !out.OK {
		return errors.New("worker health check failed")
	}
	return nil
}

func (c *workerRPCClient) SemanticStatus(ctx context.Context) (semantic.Status, error) {
	var st semantic.Status
	err := c.doJSON(ctx, http.MethodGet, "/semantic/status", nil, &st, 5*time.Second)
	return st, err
}

func (c *workerRPCClient) SemanticRun(ctx context.Context) (int, *semantic.Status, error) {
	var out struct {
		Indexed int              `json:"indexed"`
		Status  *semantic.Status `json:"status"`
	}
	err := c.doJSON(ctx, http.MethodPost, "/semantic/run", object{}, &out, 120*time.Second)
	return out.Indexed, out.Status, err
}

func (c *workerRPCClient) SemanticReset(ctx context.Context) (int64, *semantic.Status, error) {
	var out struct {
		Reset  int64            `json:"reset"`
		Status *semantic.Status `json:"status"`
	}
	err := c.doJSON(ctx, http.MethodPost, "/semantic/reset", object{}, &out, 30*time.Second)
	return out.Reset, out.Status, err
}

func (c *workerRPCClient) ExportMessages(ctx context.Context, req exporter.MessagesRequest) (exporter.MessagesResponse, error) {
	var out exporter.MessagesResponse
	err := c.doJSON(ctx, http.MethodPost, "/exports/messages", req, &out, 10*time.Minute)
	return out, err
}

func (c *workerRPCClient) ExportUser(ctx context.Context, req exporter.UserRequest) (exporter.UserResponse, error) {
	var out exporter.UserResponse
	err := c.doJSON(ctx, http.MethodPost, "/exports/user", req, &out, 10*time.Minute)
	return out, err
}

type analysisSubmitter interface {
	Submit(ctx context.Context, req *pb.SubmitRequest) (*pb.SubmitReply, error)
	Close() error
}

type analysisGRPCClient struct {
	socketPath string
	mu         sync.Mutex
	conn       *grpc.ClientConn
	client     pb.AnalysisClient
}

func newAnalysisGRPCClient(socketPath string) *analysisGRPCClient {
	raw := strings.TrimSpace(socketPath)
	if raw == "" {
		return nil
	}
	abs, err := filepath.Abs(raw)
	if err == nil {
		raw = abs
	}
	return &analysisGRPCClient{socketPath: raw}
}

func (c *analysisGRPCClient) dial() (pb.AnalysisClient, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.client != nil {
		return c.client, nil
	}
	conn, err := grpc.NewClient("unix:"+c.socketPath, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return nil, err
	}
	c.conn = conn
	c.client = pb.NewAnalysisClient(conn)
	return c.client, nil
}

func (c *analysisGRPCClient) Submit(ctx context.Context, req *pb.SubmitRequest) (*pb.SubmitReply, error) {
	if c == nil || c.socketPath == "" {
		return &pb.SubmitReply{
			StatusCode: 503,
			Code:       "AI_SERVICE_UNAVAILABLE",
			Error:      "Analysis service unavailable",
		}, nil
	}
	if _, statErr := os.Stat(c.socketPath); statErr != nil {
		return &pb.SubmitReply{
			StatusCode: 503,
			Code:       "AI_SERVICE_UNAVAILABLE",
			Error:      "Analysis service unavailable",
		}, nil
	}
	client, err := c.dial()
	if err != nil {
		return &pb.SubmitReply{
			StatusCode: 503,
			Code:       "AI_SERVICE_UNAVAILABLE",
			Error:      "Analysis service unavailable",
		}, nil
	}
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	reply, err := client.Submit(callCtx, req)
	if err != nil || reply == nil {
		_ = c.Close()
		return &pb.SubmitReply{
			StatusCode: 503,
			Code:       "AI_SERVICE_UNAVAILABLE",
			Error:      "Analysis service unavailable",
		}, nil
	}
	return reply, nil
}

func (c *analysisGRPCClient) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	conn := c.conn
	c.conn = nil
	c.client = nil
	c.mu.Unlock()
	if conn != nil {
		return conn.Close()
	}
	return nil
}
