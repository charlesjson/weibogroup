// Test peer for the cross-language contracts. Only cmd/weibogroup-migrate
// is an operational command; this peer receives synthetic events on stdin.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"gorm.io/gorm"
	"weibogroup/internal/archive"
	"weibogroup/internal/models"
	"weibogroup/internal/realtime"
	"weibogroup/internal/workerconfig"
)

func writeConfig(out *json.Encoder, cfg workerconfig.Application) error {
	zone, err := cfg.Location()
	if err != nil {
		return err
	}
	winter, summer := time.Unix(1704067200, 0).In(zone), time.Unix(1719792000, 0).In(zone)
	_, w := winter.Zone()
	_, s := summer.Zone()
	const layout = "2006-01-02 15:04"
	return out.Encode(struct {
		workerconfig.Application
		Rule         string `json:"rule"`
		Winter       string `json:"winter"`
		Summer       string `json:"summer"`
		WinterOffset int    `json:"winterOffset"`
		SummerOffset int    `json:"summerOffset"`
	}{cfg, zone.String(), winter.Format(layout), summer.Format(layout), w, s})
}

func run(ctx context.Context) error {
	out := json.NewEncoder(os.Stdout)
	if len(os.Args) > 1 && os.Args[1] == "times" {
		var cases []struct {
			Path   string
			Epochs []int64
		}
		if err := json.NewDecoder(os.Stdin).Decode(&cases); err != nil {
			return err
		}
		for _, sample := range cases {
			cfg, err := workerconfig.LoadApplication(sample.Path)
			if err != nil {
				if err := out.Encode(nil); err != nil {
					return err
				}
				continue
			}
			rule, err := cfg.Location()
			if err != nil {
				return err
			}
			var values [][]any
			for _, epoch := range sample.Epochs {
				local := time.Unix(epoch, 0).In(rule)
				_, offset := local.Zone()
				values = append(values, []any{local.Format("2006-01-02 15:04:05"), offset})
			}
			if err := out.Encode([]any{cfg.Timezone, rule.String(), values}); err != nil {
				return err
			}
		}
		return nil
	}
	if len(os.Args) > 1 && os.Args[1] == "configs" {
		for _, path := range os.Args[2:] {
			cfg, err := workerconfig.LoadApplication(path)
			if err != nil {
				err = out.Encode(nil)
			} else {
				err = writeConfig(out, cfg)
			}
			if err != nil {
				return err
			}
		}
		return nil
	}
	path := ""
	if len(os.Args) == 3 && os.Args[1] == "config" {
		path = os.Args[2]
	}
	cfg, err := workerconfig.LoadApplication(path)
	if err != nil {
		return err
	}
	if len(os.Args) < 2 {
		return errors.New("missing peer mode")
	}
	if os.Args[1] == "config" {
		return writeConfig(out, cfg)
	}
	bus, err := realtime.New(cfg)
	if err != nil {
		return err
	}
	defer bus.Close()
	switch os.Args[1] {
	case "publish":
		dec := json.NewDecoder(os.Stdin)
		for {
			var event realtime.Event
			if err := dec.Decode(&event); err != nil {
				if errors.Is(err, io.EOF) {
					return nil
				}
				return err
			}
			if err := bus.Publish(ctx, event); err != nil {
				return err
			}
			if err := out.Encode("published"); err != nil {
				return err
			}
		}
	case "subscribe":
		sub, err := bus.Subscribe(ctx)
		if err != nil {
			return err
		}
		defer sub.Close()
		if err := out.Encode("subscribed"); err != nil {
			return err
		}
		for event := range sub.Events {
			if err := out.Encode(event); err != nil {
				return err
			}
		}
		return nil
	case "watch", "state", "transaction", "commit":
		db, err := archive.Open(ctx, cfg.DatabaseURL, "contract-peer", nil)
		if err != nil {
			return err
		}
		defer db.SQL.Close()
		if os.Args[1] == "state" {
			state, err := archive.ReadGroupState(ctx, db.ORM, "legacy-owner", "alias", "7")
			if err != nil {
				return err
			}
			return out.Encode(state)
		}
		if os.Args[1] == "commit" {
			if len(os.Args) != 3 {
				return errors.New("commit expects a fixture MID")
			}
			return db.ORM.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
				msgTime := int64(1700000000)
				content := "fixture"
				return tx.Create(&models.Message{
					AccountID:   "alias",
					GroupID:     "7",
					MessageID:   os.Args[2],
					MessageTime: &msgTime,
					Content:     &content,
					RawJSON:     []byte("{}"),
					InsertedAt:  1,
					UpdatedAt:   1,
				}).Error
			})
		}
		if os.Args[1] == "watch" {
			interval := 250 * time.Millisecond
			if len(os.Args) == 3 {
				interval, err = time.ParseDuration(os.Args[2])
				if err != nil {
					return err
				}
			}
			return bus.WatchGroup(ctx, db.ORM, "legacy-owner", "alias", "7", interval, func(s archive.GroupState) error {
				return out.Encode([]any{s.Found, s.MessageCount, s.NewestMessageID.String, s.LastMessageTime.Int64, s.QuoteRevision, s.TailRecalled})
			})
		}
		// Use a single pool slot. Repositories must see this uncommitted write
		// on tx; a query routed back through the root pool would time out.
		ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		err = db.ORM.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := tx.Model(&models.Group{}).Where("account_id = ? AND group_id = ?", "alias", "7").Update("quote_revision", 73).Error; err != nil {
				return err
			}
			state, err := archive.ReadGroupState(ctx, tx, "legacy-owner", "alias", "7")
			if err != nil {
				return err
			}
			if !state.Found || state.QuoteRevision != 73 {
				return errors.New("transactional read missed write")
			}
			foreign, err := archive.ReadGroupState(ctx, tx, "other-owner", "alias", "7")
			if err != nil {
				return err
			}
			if foreign.Found {
				return errors.New("foreign owner can observe group")
			}
			if err := out.Encode("read uncommitted revision on tx"); err != nil {
				return err
			}
			return tx.Create(&models.Group{
				AccountID: "alias",
				GroupID:   "7",
				Name:      "duplicate",
				UpdatedAt: 1,
			}).Error
		})
		return err
	default:
		return fmt.Errorf("unknown peer mode %q", os.Args[1])
	}
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
