package main

import (
	"gorm.io/gorm"

	"weibogroup/internal/semantic"
)

type semanticConfig = semantic.Config
type semanticStatus = semantic.Status
type semanticIndexer = semantic.Indexer

func newSemanticIndexer(db *gorm.DB, env environment) *semanticIndexer {
	return semantic.NewIndexer(db, semanticConfig{
		Enabled:            env.Semantic.Enabled,
		BaseURL:            env.Semantic.BaseURL,
		APIKey:             env.Semantic.APIKey,
		Model:              env.Semantic.Model,
		Dimensions:         env.Semantic.Dimensions,
		BatchSize:          env.Semantic.BatchSize,
		ReconcileLimit:     env.Semantic.ReconcileLimit,
		PollIntervalMs:     env.Semantic.PollIntervalMs,
		RequestTimeoutMs:   env.Semantic.RequestTimeoutMs,
		MaxInputCharacters: env.Semantic.MaxInputCharacters,
	}, nil)
}
