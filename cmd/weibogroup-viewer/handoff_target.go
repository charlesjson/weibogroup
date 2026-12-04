package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"weibogroup/internal/viewer"
	"weibogroup/internal/workerconfig"
)

type configSnapshot struct {
	Path   string `json:"path"`
	Data   string `json:"data"`
	Format string `json:"format"`
}
type handoffTarget struct {
	Target json.RawMessage      `json:"target"`
	Redis  *viewer.RedisBinding `json:"redis"`
	Config configSnapshot       `json:"config"`
}

func printHandoffTarget(ctx context.Context, path string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cfg, raw, configPath, err := workerconfig.CaptureViewerDocument(path)
	if err != nil {
		return err
	}
	db, err := workerconfig.OpenDB(cfg.DatabaseURL, "viewer-target-proof")
	if err != nil {
		return err
	}
	defer db.Close()
	var result handoffTarget
	var unsettled int64
	if err = db.QueryRowContext(ctx, handoffQuery).Scan(&result.Target, &unsettled); err != nil {
		return errors.New("candidate PG target unavailable")
	}
	result.Redis, err = viewer.InspectRedisBinding(ctx, cfg)
	if err != nil {
		return err
	}
	result.Config = configSnapshot{configPath, base64.StdEncoding.EncodeToString(raw), "json"}
	data, _ := json.Marshal(result)
	fmt.Println("HANDOFF_TARGET=" + string(data))
	return nil
}
func (p *handbackPlan) guardTarget() (handoffTarget, error) {
	args := append([]string{"run", "--rm", "--no-deps", "-T", "viewer-handoff-check"}, p.guardCommand...)
	data, err := composeOutput(append(args, "-handoff-target")...)
	if err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if len(line) > 15 && line[:15] == "HANDOFF_TARGET=" {
				var out handoffTarget
				if json.Unmarshal([]byte(line[15:]), &out) == nil {
					return out, nil
				}
			}
		}
	}
	return handoffTarget{}, errors.New("candidate PG/Redis target unavailable")
}
func matchHandoffTarget(original handoffReport, target handoffTarget) error {
	if !sameTarget(original.Target, target.Target) {
		return errors.New("PG identity/schema differs from original writer")
	}
	if original.Redis == nil || target.Redis == nil || *original.Redis != *target.Redis {
		return errors.New("Redis instance or logical DB differs between original, candidate guard and released writer")
	}
	return nil
}
