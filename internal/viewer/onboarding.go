package viewer

import (
	"regexp"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/browserlogin"
	"weibogroup/internal/models"
)

const qrActive = "('pending','launching','awaiting_scan','awaiting_confirm','awaiting_code','awaiting_verification')"

var qrActiveStatuses = []string{"pending", "launching", "awaiting_scan", "awaiting_confirm", "awaiting_code", "awaiting_verification"}

var numericUID = regexp.MustCompile(`^[1-9][0-9]*$`)

func verification(input object) object {
	point := func(v object) object {
		x, ok := v["xRatio"].(float64)
		y, ok2 := v["yRatio"].(float64)
		if !ok || !ok2 || x < 0 || x > 1 || y < 0 || y > 1 {
			return nil
		}
		return object{"xRatio": x, "yRatio": y}
	}
	switch input["type"] {
	case "refresh":
		return object{"type": "refresh"}
	case "click":
		p := point(input)
		if p != nil {
			p["type"] = "click"
		}
		return p
	case "drag":
		points, _ := input["points"].([]any)
		if len(points) < 2 || len(points) > 80 {
			return nil
		}
		out := []object{}
		for _, v := range points {
			p := point(obj(v))
			if p == nil {
				return nil
			}
			out = append(out, p)
		}
		return object{"type": "drag", "points": out}
	}
	return nil
}

func readOnboardingSession(db *gorm.DB, key any, owner string) (object, error) {
	var row struct {
		ID                      int64   `gorm:"column:id"`
		TargetAccountID         *string `gorm:"column:target_account_id"`
		Label                   string  `gorm:"column:label"`
		Mode                    string  `gorm:"column:mode"`
		Status                  string  `gorm:"column:status"`
		QRImage                 *string `gorm:"column:qr_image"`
		QRExpiresAt             *int64  `gorm:"column:qr_expires_at"`
		VerificationImage       *string `gorm:"column:verification_image"`
		VerificationPrompt      *string `gorm:"column:verification_prompt"`
		VerificationRequestedAt *int64  `gorm:"column:verification_requested_at"`
		AccountID               *string `gorm:"column:account_id"`
		Error                   *string `gorm:"column:error"`
		CodeRequestedAt         *int64  `gorm:"column:code_requested_at"`
		SMSResendRequestedAt    *int64  `gorm:"column:sms_resend_requested_at"`
		CreatedAt               int64   `gorm:"column:created_at"`
		UpdatedAt               int64   `gorm:"column:updated_at"`
	}
	err := db.Model(&models.AccountOnboardingSession{}).
		Where("id = ? AND owner_user_id = ?", key, owner).
		Select(`id, target_account_id, label, mode, status,
			CASE WHEN status = 'awaiting_scan' AND qr_expires_at > EXTRACT(EPOCH FROM clock_timestamp()) THEN qr_image ELSE NULL END AS qr_image,
			qr_expires_at, verification_image, verification_prompt, verification_requested_at,
			account_id, error, code_requested_at, sms_resend_requested_at, created_at, updated_at`).
		Take(&row).Error
	if isNotFound(err) {
		return nil, apiError{404, "", "session not found"}
	}
	if err != nil {
		return nil, err
	}
	return object{
		"id":                      row.ID,
		"targetAccountId":         row.TargetAccountID,
		"label":                   row.Label,
		"mode":                    row.Mode,
		"status":                  row.Status,
		"qrImage":                 row.QRImage,
		"qrExpiresAt":             row.QRExpiresAt,
		"verificationImage":       row.VerificationImage,
		"verificationPrompt":      row.VerificationPrompt,
		"verificationRequestedAt": row.VerificationRequestedAt,
		"accountId":               row.AccountID,
		"error":                   row.Error,
		"codeRequestedAt":         row.CodeRequestedAt,
		"smsResendRequestedAt":    row.SMSResendRequestedAt,
		"createdAt":               row.CreatedAt,
		"updatedAt":               row.UpdatedAt,
	}, nil
}

func (s *Server) onboarding(r *request) (any, error) {
	id := r.PathValue("id")
	ctx := r.Context()
	db := s.gdb(ctx)
	if r.routeMethod == "GET" {
		r.w.Header().Set("Cache-Control", "no-store")
		v, e := readOnboardingSession(db, id, r.owner)
		return object{"session": v}, e
	}
	var dto object
	ok := false
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		var key any = id
		now := time.Now().Unix()
		if id == "" {
			r.w.Header().Set("Cache-Control", "no-store")
			mode := txt(r.body["mode"])
			if mode == "" {
				mode = "qr"
			}
			if mode == "sms" && browserlogin.FindBrowserBinary() == "" {
				return apiError{400, "BROWSER_UNAVAILABLE", "No local Chromium or Edge browser available for interactive login. Use QR login instead."}
			}
			if e := advisoryXactLock(tx, "weibogroup:onboarding:"+r.owner); e != nil {
				return e
			}
			var targetPtr, uidPtr, phonePtr *string
			if target, provided := r.body["targetAccountId"]; provided {
				tStr := txt(target)
				if tStr != "" {
					targetPtr = &tStr
				}
				var value string
				err := tx.Clauses(clause.Locking{Strength: "SHARE"}).
					Model(&models.Account{}).
					Where("account_id = ? AND owner_user_id = ?", target, r.owner).
					Select("COALESCE(NULLIF(uid, ''), account_id)").
					Take(&value).Error
				if isNotFound(err) {
					return apiError{404, "", "account not found"}
				}
				if err != nil {
					return err
				}
				if !numericUID.MatchString(value) {
					return apiError{409, "", "Account has no verified UID"}
				}
				uidPtr = &value
			}
			if p := r.body["phone"]; p != nil {
				pStr := txt(p)
				phonePtr = &pStr
			}
			if e := tx.Model(&models.AccountOnboardingSession{}).
				Where("owner_user_id = ? AND status IN ?", r.owner, qrActiveStatuses).
				Updates(map[string]any{
					"status":        "canceled",
					"qr_image":      nil,
					"qr_expires_at": nil,
					"updated_at":    now,
				}).Error; e != nil {
				return e
			}
			sess := models.AccountOnboardingSession{
				OwnerUserID:     r.owner,
				TargetAccountID: targetPtr,
				TargetUID:       uidPtr,
				Label:           txt(r.body["label"]),
				Mode:            mode,
				Phone:           phonePtr,
				Status:          "pending",
				CreatedAt:       now,
				UpdatedAt:       now,
			}
			if e := tx.Omit("id").Create(&sess).Error; e != nil {
				return e
			}
			key = sess.ID
		} else {
			switch r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:] {
			case "cancel":
				if err := tx.Model(&models.AccountOnboardingSession{}).
					Where("id = ? AND owner_user_id = ? AND status IN ?", id, r.owner, qrActiveStatuses).
					Updates(map[string]any{
						"status":        "canceled",
						"qr_image":      nil,
						"qr_expires_at": nil,
						"updated_at":    now,
					}).Error; err != nil {
					return err
				}
				ok = true
			case "code":
				var codePtr *string
				if r.body["code"] != nil {
					cStr := txt(r.body["code"])
					codePtr = &cStr
				}
				res := tx.Model(&models.AccountOnboardingSession{}).
					Where("id = ? AND owner_user_id = ?", id, r.owner).
					Updates(map[string]any{"code_input": codePtr, "updated_at": now})
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected == 0 {
					return apiError{404, "", "session not found"}
				}
				ok = true
				return nil
			case "resend-code":
				res := tx.Model(&models.AccountOnboardingSession{}).
					Where("id = ? AND owner_user_id = ? AND mode = 'sms' AND status = 'awaiting_code'", id, r.owner).
					Updates(map[string]any{"sms_resend_requested_at": now, "updated_at": now})
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected == 0 {
					return apiError{409, "", "SMS code can only be resent while the session is awaiting a code"}
				}
			case "verification-action":
				action := verification(r.body)
				if action == nil {
					return apiError{400, "", "invalid verification action"}
				}
				verInput := string(jsonBytes(action))
				res := tx.Model(&models.AccountOnboardingSession{}).
					Where("id = ? AND owner_user_id = ? AND status = 'awaiting_verification'", id, r.owner).
					Updates(map[string]any{"verification_input": verInput, "updated_at": now})
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected == 0 {
					if _, e := readOnboardingSession(tx, id, r.owner); e != nil {
						return e
					}
					return apiError{409, "", "verification action can only be submitted while awaiting verification"}
				}
			}
		}
		var err error
		dto, err = readOnboardingSession(tx, key, r.owner)
		return err
	})
	if err != nil {
		return nil, err
	}
	if s.browserLogins != nil {
		if id == "" {
			s.browserLogins.CancelOwner(r.owner)
		} else if strings.HasSuffix(r.URL.Path, "/cancel") {
			if sessionID, perr := strconv.ParseInt(id, 10, 64); perr == nil && sessionID > 0 {
				s.browserLogins.CancelSession(sessionID)
			}
		}
	}
	result := object{}
	if ok {
		result["ok"] = true
	}
	if dto != nil {
		if ok {
			r.w.Header().Set("Cache-Control", "no-store")
		}
		result["session"] = dto
	}
	return result, nil
}
