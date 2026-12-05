package main

import (
	"context"

	"weibogroup/internal/exporter"
)

type exportMessagesRequest = exporter.MessagesRequest
type exportMessagesResponse = exporter.MessagesResponse

func (w *worker) exportMessages(ctx context.Context, req exportMessagesRequest) (exportMessagesResponse, error) {
	if req.TimeZone == "" && w.zone != nil {
		req.TimeZone = w.zone.String()
	}
	gdb, err := w.orm()
	if err != nil {
		return exportMessagesResponse{}, err
	}
	return exporter.ExportMessages(ctx, gdb, req)
}
