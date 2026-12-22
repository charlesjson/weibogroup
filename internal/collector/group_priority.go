package collector

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"weibogroup/internal/models"
)

const defaultGroupPriorityTTL = 30 * time.Second

// Group priority ranks derived from enabled monitor_rules.
const (
	GroupRankUnmonitored        = 0
	GroupRankWildcardMonitored  = 1
	GroupRankExplicitOrWildRed  = 2
	GroupRankExplicitRedPacket  = 3
)

type monitorRuleRow struct {
	MessageTypes   string `gorm:"column:message_types"`
	Keywords       string `gorm:"column:keywords"`
	SourceAccounts string `gorm:"column:source_accounts"`
	SourceGroups   string `gorm:"column:source_groups"`
}

func (s *Store) listEnabledMonitorRulesForOwner(ctx context.Context, ownerUserID string) ([]monitorRuleRow, error) {
	if s == nil || s.orm == nil || ownerUserID == "" {
		return nil, nil
	}
	var rows []monitorRuleRow
	err := s.gdb(ctx).Model(&models.MonitorRule{}).
		Where("owner_user_id = ? AND enabled = 1", ownerUserID).
		Select("message_types, keywords, source_accounts, source_groups").
		Scan(&rows).Error
	return rows, err
}

func decodeStringSliceJSON(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" || raw == "null" {
		return nil
	}
	var vals []any
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	if dec.Decode(&vals) != nil || len(vals) == 0 {
		return nil
	}
	out := make([]string, 0, len(vals))
	for _, v := range vals {
		if v == nil {
			continue
		}
		if s := strings.TrimSpace(fmt.Sprint(v)); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func isRedEnvelopeRule(msgTypes, keywords []string) bool {
	for _, mt := range msgTypes {
		if strings.EqualFold(strings.TrimSpace(mt), "red_envelope") {
			return true
		}
	}
	for _, kw := range keywords {
		low := strings.ToLower(strings.TrimSpace(kw))
		if strings.Contains(low, "红包") || strings.Contains(low, "red_envelope") || strings.Contains(low, "redpacket") {
			return true
		}
	}
	return false
}

// GroupPrioritySnapshot captures compiled per-account group priority tiers from
// active monitor_rules so collector can poll and drain red-packet-monitored groups first.
type GroupPrioritySnapshot struct {
	explicitRanks map[string]int
	wildcardRank  int
	urgentIDs     []string
}

func compileGroupPrioritySnapshot(accountID string, rules []monitorRuleRow) GroupPrioritySnapshot {
	snap := GroupPrioritySnapshot{
		explicitRanks: make(map[string]int),
	}
	redExplicit := make(map[string]struct{})
	otherExplicit := make(map[string]struct{})

	for _, r := range rules {
		accounts := decodeStringSliceJSON(r.SourceAccounts)
		if len(accounts) > 0 && !slices.Contains(accounts, accountID) {
			continue
		}
		groups := decodeStringSliceJSON(r.SourceGroups)
		red := isRedEnvelopeRule(decodeStringSliceJSON(r.MessageTypes), decodeStringSliceJSON(r.Keywords))
		if len(groups) == 0 {
			if red {
				if snap.wildcardRank < GroupRankExplicitOrWildRed {
					snap.wildcardRank = GroupRankExplicitOrWildRed
				}
			} else if snap.wildcardRank < GroupRankWildcardMonitored {
				snap.wildcardRank = GroupRankWildcardMonitored
			}
			continue
		}
		for _, gid := range groups {
			gid = strings.TrimSpace(gid)
			if gid == "" {
				continue
			}
			if red {
				redExplicit[gid] = struct{}{}
				if snap.explicitRanks[gid] < GroupRankExplicitRedPacket {
					snap.explicitRanks[gid] = GroupRankExplicitRedPacket
				}
			} else {
				otherExplicit[gid] = struct{}{}
				if snap.explicitRanks[gid] < GroupRankExplicitOrWildRed {
					snap.explicitRanks[gid] = GroupRankExplicitOrWildRed
				}
			}
		}
	}

	if len(redExplicit) > 0 {
		snap.urgentIDs = make([]string, 0, len(redExplicit))
		for gid := range redExplicit {
			snap.urgentIDs = append(snap.urgentIDs, gid)
		}
		sort.Strings(snap.urgentIDs)
	} else if len(otherExplicit) > 0 {
		snap.urgentIDs = make([]string, 0, len(otherExplicit))
		for gid := range otherExplicit {
			snap.urgentIDs = append(snap.urgentIDs, gid)
		}
		sort.Strings(snap.urgentIDs)
	}
	return snap
}

func (s GroupPrioritySnapshot) Rank(groupID string) int {
	if r, ok := s.explicitRanks[groupID]; ok && r > s.wildcardRank {
		return r
	}
	return s.wildcardRank
}

// GroupPriorityCache caches monitor-rule-derived group priorities per account
// with a short TTL and optional atomic version counter bumped by pg_notify.
type GroupPriorityCache struct {
	store       *Store
	ownerUserID string
	accountID   string
	version     *atomic.Uint64
	ttl         time.Duration
	now         func() time.Time

	mu          sync.Mutex
	loaded      bool
	loadedAt    time.Time
	seenVersion uint64
	snapshot    GroupPrioritySnapshot
}

func NewGroupPriorityCache(store *Store, ownerUserID, accountID string, version *atomic.Uint64) *GroupPriorityCache {
	return &GroupPriorityCache{
		store:       store,
		ownerUserID: ownerUserID,
		accountID:   accountID,
		version:     version,
		ttl:         defaultGroupPriorityTTL,
		now:         time.Now,
	}
}

func (c *GroupPriorityCache) Invalidate() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.loaded = false
	c.mu.Unlock()
}

func (c *GroupPriorityCache) Snapshot(ctx context.Context) GroupPrioritySnapshot {
	if c == nil || c.store == nil || c.ownerUserID == "" {
		return GroupPrioritySnapshot{}
	}
	var curVer uint64
	if c.version != nil {
		curVer = c.version.Load()
	}
	now := c.now()

	c.mu.Lock()
	if c.loaded && c.seenVersion == curVer && now.Sub(c.loadedAt) < c.ttl {
		snap := c.snapshot
		c.mu.Unlock()
		return snap
	}
	prev := c.snapshot
	c.mu.Unlock()

	rules, err := c.store.listEnabledMonitorRulesForOwner(ctx, c.ownerUserID)
	if err != nil {
		// Graceful degradation: retain last known snapshot on transient DB error.
		return prev
	}
	snap := compileGroupPrioritySnapshot(c.accountID, rules)

	c.mu.Lock()
	c.snapshot = snap
	c.loaded = true
	c.loadedAt = now
	c.seenVersion = curVer
	c.mu.Unlock()
	return snap
}

// SortGroups returns a stable copy of groups ordered by monitor-rule priority
// descending (explicit red_envelope groups first), preserving existing order
// for ties.
func (c *GroupPriorityCache) SortGroups(ctx context.Context, groups []ResolvedGroup) []ResolvedGroup {
	if len(groups) <= 1 {
		return groups
	}
	snap := c.Snapshot(ctx)
	if len(snap.explicitRanks) == 0 {
		return groups
	}
	out := make([]ResolvedGroup, len(groups))
	copy(out, groups)
	slices.SortStableFunc(out, func(a, b ResolvedGroup) int {
		ra, rb := snap.Rank(a.ID), snap.Rank(b.ID)
		if ra != rb {
			if ra > rb {
				return -1
			}
			return 1
		}
		return 0
	})
	return out
}

// UrgentGroupIDs returns explicitly monitored (red_envelope first) group IDs
// for prioritizing WebIM inbox draining.
func (c *GroupPriorityCache) UrgentGroupIDs(ctx context.Context) []string {
	if c == nil {
		return nil
	}
	return c.Snapshot(ctx).urgentIDs
}
