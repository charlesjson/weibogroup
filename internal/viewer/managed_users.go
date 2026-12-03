package viewer

import (
	"database/sql"
	"errors"
	"strings"

	"github.com/google/uuid"
)

func (s *Server) manageUsers(r *request) (any, error) {
	ctx := r.Context()
	var admin bool
	if err := s.db.QueryRowContext(ctx, "select exists(select 1 from app_users where id=$1 and role='admin' and status='active')", r.owner).Scan(&admin); err != nil {
		return nil, err
	}
	if !admin {
		return nil, apiError{403, "ADMINISTRATOR_REQUIRED", "Administrator role is required"}
	}
	if r.routeMethod == "GET" {
		if strings.HasSuffix(r.URL.Path, "security-audit") {
			events, err := s.rows(ctx, `select e.id,e.actor_user_id "actorUserId",e.target_user_id "targetUserId",a.username "actorUsername",t.username "targetUsername",e.action,e.outcome,e.ip_address "ipAddress",e.user_agent "userAgent",e.detail_json "detailJson",e.created_at "createdAt" from security_audit_events e left join app_users a on a.id=e.actor_user_id left join app_users t on t.id=e.target_user_id order by e.created_at desc,e.id desc limit $1`, r.num("limit", 200))
			return object{"events": events}, err
		}
		users, err := s.rows(ctx, `select `+userFields+`,(select count(*) from accounts where owner_user_id=u.id) "accountCount",(select count(*) from api_tokens where owner_user_id=u.id) "apiTokenCount",(select count(*) from monitor_rules where owner_user_id=u.id) "ruleCount",(select count(*) from user_sessions where user_id=u.id and revoked_at is null and expires_at>floor(extract(epoch from now()))) "activeSessionCount" from app_users u order by created_at,id`)
		return object{"users": users}, err
	}
	id := r.PathValue("userId")
	create := id == ""
	reset := r.Pattern == "POST /api/admin/application-users/{userId}/reset-password"
	revoke := r.Pattern == "POST /api/admin/application-users/{userId}/revoke-sessions"
	if id == r.owner {
		return nil, apiError{409, "SELF_MANAGEMENT_FORBIDDEN", "Use the normal account controls instead of mutating the current administrator here"}
	}
	name, hasName := r.body["username"]
	if hasName && (create || r.routeMethod == "PATCH") {
		name = normalizeName(txt(name))
		if !usernamePattern.MatchString(txt(name)) {
			return nil, apiError{400, "INVALID_USERNAME", "Username format is invalid"}
		}
	}
	var hash string
	if create || reset {
		p := txt(r.body["password"])
		if !passwordValid(p) {
			return nil, apiError{400, "INVALID_PASSWORD", "Password length is invalid"}
		}
		var err error
		hash, err = passwordHash(p)
		if err != nil {
			return nil, err
		}
	}
	var result any
	var action string
	detail := object{}
	err := transaction(ctx, s.db, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "select pg_advisory_xact_lock(20260731)"); err != nil {
			return err
		}
		var role string
		err := tx.QueryRowContext(ctx, "select role from app_users where id=$1 and status='active' for update", r.owner).Scan(&role)
		if errors.Is(err, sql.ErrNoRows) || err == nil && role != "admin" {
			return apiError{403, "ADMINISTRATOR_REQUIRED", "Active administrator role is required"}
		}
		if err != nil {
			return err
		}
		if create {
			id = uuid.NewString()
			role = txt(r.body["role"])
			if role == "" {
				role = "user"
			}
			_, err = tx.ExecContext(ctx, "insert into app_users(id,username,password_hash,role,status,created_at,updated_at) values($1,$2,$3,$4,'active',"+epoch+","+epoch+")", id, name, hash, role)
			action = "user.create"
			detail = object{"username": name, "role": role}
		} else {
			var oldRole, status string
			err = tx.QueryRowContext(ctx, "select role,status from app_users where id=$1 for update", id).Scan(&oldRole, &status)
			if errors.Is(err, sql.ErrNoRows) {
				return apiError{404, "APPLICATION_USER_NOT_FOUND", "Application user not found"}
			}
			if err != nil {
				return err
			}
			if reset {
				_, err = tx.ExecContext(ctx, "update app_users set password_hash=$2,updated_at="+epoch+" where id=$1", id, hash)
				action = "user.password.reset"
			} else if revoke {
				action = "user.sessions.revoke"
			} else {
				if oldRole == "admin" && status == "active" && (r.body["role"] == "user" || r.body["status"] == "disabled") {
					var others bool
					if err := tx.QueryRowContext(ctx, "select exists(select 1 from app_users where role='admin' and status='active' and id<>$1)", id).Scan(&others); err != nil {
						return err
					}
					if !others {
						return apiError{409, "LAST_ADMINISTRATOR_REQUIRED", "At least one active administrator must remain"}
					}
				}
				_, err = tx.ExecContext(ctx, "update app_users set username=coalesce($2,username),role=coalesce($3,role),status=coalesce($4,status),updated_at="+epoch+" where id=$1", id, name, r.body["role"], r.body["status"])
				detail = r.body
				action = "user.update"
			}
		}
		if constraint(err, "") {
			return taken
		}
		if err != nil {
			return err
		}
		if reset || revoke || r.body["status"] == "disabled" {
			if _, err := tx.ExecContext(ctx, "update user_sessions set revoked_at="+epoch+" where user_id=$1 and revoked_at is null", id); err != nil {
				return err
			}
		}
		result = object{"ok": true}
		if !reset && !revoke {
			u, err := row(ctx, tx, "select "+userFields+" from app_users where id=$1", id)
			if err != nil {
				return err
			}
			result = object{"user": u}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if create {
		r.status = 201
	}
	s.event(r, r.owner, id, action, "success", detail)
	return result, nil
}
