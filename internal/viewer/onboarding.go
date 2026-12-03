package viewer

import (
	"database/sql"
	"errors"
	"regexp"
	"strings"
)

const qrActive = "('pending','launching','awaiting_scan','awaiting_confirm','awaiting_code','awaiting_verification')"
const qrFields = `id,target_account_id "targetAccountId",label,mode,status,
 case when status='awaiting_scan' and qr_expires_at>extract(epoch from clock_timestamp()) then qr_image else null end "qrImage",qr_expires_at "qrExpiresAt",
 verification_image "verificationImage",verification_prompt "verificationPrompt",verification_requested_at "verificationRequestedAt",account_id "accountId",error,
 code_requested_at "codeRequestedAt",sms_resend_requested_at "smsResendRequestedAt",created_at "createdAt",updated_at "updatedAt"`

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

func (s *Server) onboarding(r *request) (any, error) {
	id := r.PathValue("id")
	ctx := r.Context()
	read := func(db queryer, key any) (object, error) {
		v, e := row(ctx, db, "select "+qrFields+" from account_onboarding_sessions where id=$1 and owner_user_id=$2", key, r.owner)
		if errors.Is(e, sql.ErrNoRows) {
			return nil, apiError{404, "", "session not found"}
		}
		return v, e
	}
	if r.routeMethod == "GET" {
		r.w.Header().Set("Cache-Control", "no-store")
		v, e := read(s.db, id)
		return object{"session": v}, e
	}
	var dto object
	ok := false
	err := transaction(ctx, s.db, func(tx *sql.Tx) error {
		var key any = id
		if id == "" {
			r.w.Header().Set("Cache-Control", "no-store")
			mode := txt(r.body["mode"])
			if mode == "sms" {
				return apiError{400, "", "Use QR login and confirm in the Weibo app"}
			}
			if _, e := tx.ExecContext(ctx, "select pg_advisory_xact_lock(hashtext($1))", "weibogroup:onboarding:"+r.owner); e != nil {
				return e
			}
			var uid any
			if target, provided := r.body["targetAccountId"]; provided {
				var value string
				err := tx.QueryRowContext(ctx, "select coalesce(nullif(uid,''),account_id) from accounts where account_id=$1 and owner_user_id=$2 for share", target, r.owner).Scan(&value)
				if errors.Is(err, sql.ErrNoRows) {
					return apiError{404, "", "account not found"}
				}
				if err != nil {
					return err
				}
				if !numericUID.MatchString(value) {
					return apiError{409, "", "Account has no verified UID"}
				}
				uid = value
			}
			if _, e := tx.ExecContext(ctx, "update account_onboarding_sessions set status='canceled',qr_image=null,qr_expires_at=null,updated_at="+epoch+" where owner_user_id=$1 and status in "+qrActive, r.owner); e != nil {
				return e
			}
			var n int
			e := tx.QueryRowContext(ctx, "insert into account_onboarding_sessions(owner_user_id,target_account_id,target_uid,label,mode,phone,status,created_at,updated_at) values($1,$2,$3,$4,$5,$6,'pending',"+epoch+","+epoch+") returning id", r.owner, r.body["targetAccountId"], uid, txt(r.body["label"]), mode, r.body["phone"]).Scan(&n)
			if e != nil {
				return e
			}
			key = n
		} else {
			var res sql.Result
			var err error
			switch r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:] {
			case "cancel":
				res, err = tx.ExecContext(ctx, "update account_onboarding_sessions set status='canceled',qr_image=null,qr_expires_at=null,updated_at="+epoch+" where id=$1 and owner_user_id=$2 and status in "+qrActive, id, r.owner)
				ok = true
			case "code":
				res, err = tx.ExecContext(ctx, "update account_onboarding_sessions set code_input=$3,updated_at="+epoch+" where id=$1 and owner_user_id=$2", id, r.owner, r.body["code"])
				if err == nil {
					if n, _ := res.RowsAffected(); n == 0 {
						return apiError{404, "", "session not found"}
					}
				}
				ok = true
				return err
			case "resend-code":
				res, err = tx.ExecContext(ctx, "update account_onboarding_sessions set sms_resend_requested_at="+epoch+",updated_at="+epoch+" where id=$1 and owner_user_id=$2 and mode='sms' and status='awaiting_code'", id, r.owner)
				if err == nil {
					if n, _ := res.RowsAffected(); n == 0 {
						return apiError{409, "", "SMS code can only be resent while the session is awaiting a code"}
					}
				}
			case "verification-action":
				action := verification(r.body)
				if action == nil {
					return apiError{400, "", "invalid verification action"}
				}
				res, err = tx.ExecContext(ctx, "update account_onboarding_sessions set verification_input=$3,updated_at="+epoch+" where id=$1 and owner_user_id=$2 and status='awaiting_verification'", id, r.owner, string(jsonBytes(action)))
				if err == nil {
					if n, _ := res.RowsAffected(); n == 0 {
						if _, e := read(tx, id); e != nil {
							return e
						}
						return apiError{409, "", "verification action can only be submitted while awaiting verification"}
					}
				}
			}
			if err != nil {
				return err
			}
		}
		var err error
		dto, err = read(tx, key)
		return err
	})
	if err != nil {
		return nil, err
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
