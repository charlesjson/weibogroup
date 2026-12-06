package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"time"
	"weibogroup/internal/viewer"
	"weibogroup/internal/workerconfig"
)

type handoffApproval struct {
	Original handoffReport `json:"original"`
	Query    string        `json:"query"`
}

func verifyHandoffApproval(ctx context.Context, cfg workerconfig.Application, operation string) error {
	path := os.Getenv("WG_HANDOFF_APPROVAL_FILE")
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return errors.New("handoff approval unavailable")
	}
	var approval handoffApproval
	if json.Unmarshal(raw, &approval) != nil || approval.Original.Instance == "" {
		return errors.New("invalid handoff approval")
	}
	if operation != "" && operation != approval.Original.Instance {
		return errors.New("retirement operation differs from approval")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	db, err := workerconfig.OpenDB(cfg.DatabaseURL, "viewer-approved-target")
	if err != nil {
		return err
	}
	defer db.Close()
	orm, err := workerconfig.OpenGorm(db)
	if err != nil {
		return errors.New("approved PG target cannot be checked")
	}
	var actual handoffTarget
	var unsettled int64
	if actual.Target, unsettled, err = queryHandoffTarget(ctx, orm); err != nil {
		return errors.New("approved PG target cannot be checked")
	}
	_ = unsettled
	actual.Redis, err = viewer.InspectRedisBinding(ctx, cfg)
	if err != nil {
		return err
	}
	return matchHandoffTarget(approval.Original, actual)
}
