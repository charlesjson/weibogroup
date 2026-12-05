package main

import (
	"context"

	"weibogroup/internal/exporter"
)

type exportUserRequest = exporter.UserRequest
type exportUserAssetsSummary = exporter.UserAssetsSummary
type exportUserResponse = exporter.UserResponse

func (w *worker) exportUser(ctx context.Context, req exportUserRequest) (exportUserResponse, error) {
	if req.TimeZone == "" && w.zone != nil {
		req.TimeZone = w.zone.String()
	}
	gdb, err := w.orm()
	if err != nil {
		return exportUserResponse{}, err
	}
	return exporter.ExportUser(ctx, gdb, req)
}
