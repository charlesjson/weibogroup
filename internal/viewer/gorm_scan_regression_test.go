package viewer

import (
	"sync"
	"testing"

	gormschema "gorm.io/gorm/schema"
)

func TestGormEmbeddedRowSchemaColumns(t *testing.T) {
	type adminJobRow struct {
		HistoryJobRow
		GroupName     *string `gorm:"column:group_name"`
		AccountLabel  string  `gorm:"column:account_label"`
		WorkerOnline  bool    `gorm:"column:worker_online"`
		RuntimeStatus string  `gorm:"column:runtime_status"`
	}
	type trashRow struct {
		MessageHydrateRow
		DeletedAt *int64 `gorm:"column:deleted_at"`
	}
	type userProfileWithTotal struct {
		UserProfileRow
		TotalCount int64 `gorm:"column:total_count"`
	}

	cases := []struct {
		name string
		val  any
		cols []string
	}{
		{
			name: "adminJobRow",
			val:  &adminJobRow{},
			cols: []string{
				"id", "account_id", "group_id", "status", "job_kind",
				"request_count", "requested_pages", "interval_seconds", "duration_seconds",
				"fetched_count", "saved_count", "created_at", "runtime_status",
			},
		},
		{
			name: "trashRow",
			val:  &trashRow{},
			cols: []string{
				"account_id", "group_id", "message_id", "message_time", "content", "deleted_at",
			},
		},
		{
			name: "userProfileWithTotal",
			val:  &userProfileWithTotal{},
			cols: []string{
				"uid", "screen_name", "profile_url", "scraped_at", "updated_at", "total_count",
			},
		},
		{
			name: "aiScheduleRunnableRow",
			val:  &aiScheduleRunnableRow{},
			cols: []string{
				"id", "owner_user_id", "account_id", "group_id", "enabled",
				"time_zone", "scheduled_time", "prompt", "prompt_profile_id",
				"next_run_date", "created_at", "updated_at", "run_id", "summary_date",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			parsed, err := gormschema.Parse(tc.val, &sync.Map{}, gormschema.NamingStrategy{})
			if err != nil {
				t.Fatalf("schema.Parse(%s) failed: %v", tc.name, err)
			}
			for _, col := range tc.cols {
				if _, ok := parsed.FieldsByDBName[col]; !ok {
					t.Errorf("%s missing GORM DB column %q (embedded struct not exported?)", tc.name, col)
				}
			}
		})
	}
}
