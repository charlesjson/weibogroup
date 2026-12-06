package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRunHealthcheck(t *testing.T) {
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer okSrv.Close()
	if err := runHealthcheck(context.Background(), okSrv.URL+"/health/ready"); err != nil {
		t.Fatalf("expected nil error on 200 OK, got %v", err)
	}

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer failSrv.Close()
	if err := runHealthcheck(context.Background(), failSrv.URL+"/health/ready"); err == nil {
		t.Fatal("expected error on 503 response")
	}
}
