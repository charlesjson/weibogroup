package models

import (
	"database/sql"
	"errors"
	"fmt"
	"testing"

	"github.com/lib/pq"
	"gorm.io/gorm"
)

func TestMessageIDOrderingHelpers(t *testing.T) {
	if got := MessageIDOrderFor("rp.message_id"); got == MessageIDOrder || got == "" {
		t.Fatalf("unexpected MessageIDOrderFor output: %q", got)
	}
	if !(MessageIDOrderKey("9") < MessageIDOrderKey("10")) {
		t.Fatalf("expected numeric order: %q < %q", MessageIDOrderKey("9"), MessageIDOrderKey("10"))
	}
	if MessageIDOrderKey("000") != "0:0000000001:0" {
		t.Fatalf("unexpected zero key: %q", MessageIDOrderKey("000"))
	}
	if !(MessageIDOrderKey("999999") < MessageIDOrderKey("abc")) {
		t.Fatalf("expected numeric before non-numeric: %q vs %q", MessageIDOrderKey("999999"), MessageIDOrderKey("abc"))
	}
}

func TestGormErrorHelpers(t *testing.T) {
	if !IsNotFound(gorm.ErrRecordNotFound) || !IsNotFound(fmt.Errorf("wrap: %w", sql.ErrNoRows)) {
		t.Fatal("expected IsNotFound to match gorm and sql not found errors")
	}
	if IsNotFound(errors.New("other")) {
		t.Fatal("unexpected IsNotFound match")
	}
	if !IsUniqueViolation(gorm.ErrDuplicatedKey, "") || IsUniqueViolation(gorm.ErrDuplicatedKey, "uq_custom") {
		t.Fatal("unexpected gorm.ErrDuplicatedKey matching")
	}
	pqErr := &pq.Error{Code: "23505", Constraint: "uq_accounts_profile_dir"}
	if !IsUniqueViolation(pqErr, "") || !IsUniqueViolation(pqErr, "uq_accounts_profile_dir") || IsUniqueViolation(pqErr, "other") {
		t.Fatal("unexpected pq.Error unique violation matching")
	}
}
