package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"time"
)

func workerSocketPath(analysisSocket string) string {
	return filepath.Join(filepath.Dir(analysisSocket), "worker.sock")
}

func writeJSONResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func (w *worker) newControlHTTPServer() *http.Server {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", func(rw http.ResponseWriter, _ *http.Request) {
		writeJSONResponse(rw, http.StatusOK, map[string]any{"ok": true})
	})

	mux.HandleFunc("GET /semantic/status", func(rw http.ResponseWriter, _ *http.Request) {
		if w.semantic == nil {
			writeJSONResponse(rw, http.StatusOK, semanticStatus{})
			return
		}
		writeJSONResponse(rw, http.StatusOK, w.semantic.Status())
	})

	mux.HandleFunc("POST /semantic/run", func(rw http.ResponseWriter, r *http.Request) {
		if w.semantic == nil {
			writeJSONResponse(rw, http.StatusOK, map[string]any{"indexed": 0})
			return
		}
		indexed, err := w.semantic.RunBatch(r.Context())
		if err != nil {
			writeJSONResponse(rw, http.StatusInternalServerError, map[string]any{
				"error":   err.Error(),
				"indexed": indexed,
				"status":  w.semantic.Status(),
			})
			return
		}
		writeJSONResponse(rw, http.StatusOK, map[string]any{
			"indexed": indexed,
			"status":  w.semantic.Status(),
		})
	})

	mux.HandleFunc("POST /semantic/reset", func(rw http.ResponseWriter, r *http.Request) {
		if w.semantic == nil {
			writeJSONResponse(rw, http.StatusOK, map[string]any{"reset": 0})
			return
		}
		reset, err := w.semantic.Reset(r.Context())
		if err != nil {
			writeJSONResponse(rw, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSONResponse(rw, http.StatusOK, map[string]any{
			"reset":  reset,
			"status": w.semantic.Status(),
		})
	})

	mux.HandleFunc("POST /exports/messages", func(rw http.ResponseWriter, r *http.Request) {
		var req exportMessagesRequest
		if err := json.NewDecoder(http.MaxBytesReader(rw, r.Body, 1<<20)).Decode(&req); err != nil {
			writeJSONResponse(rw, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
			return
		}
		res, err := w.exportMessages(r.Context(), req)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, context.Canceled) {
				status = 499
			}
			writeJSONResponse(rw, status, map[string]any{"error": err.Error()})
			return
		}
		writeJSONResponse(rw, http.StatusOK, res)
	})

	mux.HandleFunc("POST /exports/user", func(rw http.ResponseWriter, r *http.Request) {
		var req exportUserRequest
		if err := json.NewDecoder(http.MaxBytesReader(rw, r.Body, 1<<20)).Decode(&req); err != nil {
			writeJSONResponse(rw, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
			return
		}
		res, err := w.exportUser(r.Context(), req)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, context.Canceled) {
				status = 499
			}
			writeJSONResponse(rw, status, map[string]any{"error": err.Error()})
			return
		}
		writeJSONResponse(rw, http.StatusOK, res)
	})

	return &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
}

func (w *worker) serveControlSocket(ctx context.Context, analysisSocket string) (func(), error) {
	sock := workerSocketPath(analysisSocket)
	ln, err := listen(sock)
	if err != nil {
		return nil, err
	}
	srv := w.newControlHTTPServer()
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Warn("worker control socket stopped unexpectedly", "error", err)
		}
	}()
	stopFn := func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		_ = ln.Close()
		<-done
	}
	go func() {
		<-ctx.Done()
		stopFn()
	}()
	slog.Info("worker control socket ready", "socket", sock)
	return stopFn, nil
}
