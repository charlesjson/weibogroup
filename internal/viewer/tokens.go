package viewer

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"weibogroup/internal/jsvalue"
)

const tokenFields = `id,name,prefix,array(select x from jsonb_array_elements_text(scopes) with ordinality v(x,n) where x in ('api:read','api:write') group by x order by min(n)) scopes,expires_at "expiresAt",last_used_at "lastUsedAt",revoked_at "revokedAt",
 case when revoked_at is not null then 'revoked' when expires_at<=floor(extract(epoch from now())) then 'expired' else 'active' end status,
 request_count "requestCount",error_count "errorCount",coalesce(error_count::float8/nullif(request_count,0),0) "errorRate",
 round(total_duration_ms::numeric/nullif(request_count,0),2) "averageDurationMs",last_status_code "lastStatusCode",created_at "createdAt"`

func (s *Server) tokens(r *request) (any, error) {
	ctx := r.Context()
	id := r.PathValue("id")
	absent := apiError{404, "API_TOKEN_NOT_FOUND", "API token not found"}
	if id == "" {
		if r.routeMethod == "GET" {
			list, err := s.rows(ctx, "select "+tokenFields+" from api_tokens where owner_user_id=$1 order by created_at desc,id desc", r.owner)
			return object{"tokens": list}, err
		}
		name := jsvalue.Trim(txt(r.body["name"]))
		if name == "" {
			return nil, apiError{400, "INVALID_TOKEN_NAME", "name must not be blank"}
		}
		if expires, ok := r.body["expiresAt"].(float64); ok && expires <= float64(time.Now().Unix()) {
			return nil, apiError{400, "INVALID_TOKEN_EXPIRY", "expiresAt must be in the future"}
		}
		token := "wg_ai_" + randomToken(32)
		var data []byte
		err := s.db.QueryRowContext(ctx, `with saved as(insert into api_tokens(owner_user_id,name,prefix,token_hash,scopes,expires_at,created_at)
  values($1,$2,$3,$4,$5,$6,`+epoch+`) returning *) select row_to_json(v) from(select `+tokenFields+` from saved) v`, r.owner, name, token[:14], digest(token), string(jsonBytes(r.body["scopes"])), r.body["expiresAt"]).Scan(&data)
		if err != nil {
			return nil, err
		}
		r.status = 201
		return object{"token": token, "record": json.RawMessage(data)}, nil
	}
	n, err := strconv.ParseInt(id, 10, 32)
	if err != nil || n < 1 {
		return nil, absent
	}
	if r.routeMethod == "DELETE" {
		res, err := s.db.ExecContext(ctx, "delete from api_tokens where id=$1 and owner_user_id=$2", n, r.owner)
		if err != nil {
			return nil, err
		}
		if m, _ := res.RowsAffected(); m == 0 {
			return nil, absent
		}
		r.status = 204
		return nil, nil
	}
	if r.routeMethod == "POST" {
		var data []byte
		err := s.db.QueryRowContext(ctx, `with saved as(update api_tokens set revoked_at=coalesce(revoked_at,`+epoch+`) where id=$1 and owner_user_id=$2 returning *) select row_to_json(v) from(select `+tokenFields+` from saved) v`, n, r.owner).Scan(&data)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, absent
		}
		return json.RawMessage(data), err
	}
	from, to := r.q.Get("from"), r.q.Get("to")
	if from != "" && to != "" && r.num("from", 0) > r.num("to", 0) {
		return nil, apiError{400, "INVALID_AUDIT_RANGE", "from must be earlier than or equal to to"}
	}
	token, err := row(ctx, s.db, "select "+tokenFields+" from api_tokens where id=$1 and owner_user_id=$2", n, r.owner)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, absent
	}
	if err != nil {
		return nil, err
	}
	where := ` from api_token_audit_logs l join api_tokens t on t.id=l.token_id where t.owner_user_id=$1 and t.id=$2 and ($3::int is null or l.created_at>=$3) and ($4::int is null or l.created_at<=$4)
 and (case $5::text when 'error' then l.status_code>=400 when 'success' then l.status_code<400 else true end)`
	args := []any{r.owner, n, opt(from), opt(to), r.q.Get("outcome")}
	var count int
	if err := s.db.QueryRowContext(ctx, "select count(*)"+where, args...).Scan(&count); err != nil {
		return nil, err
	}
	logs, err := s.rows(ctx, `select l.id,l.token_id "tokenId",l.request_id "requestId",l.method,l.route,l.operation_id "operationId",l.account_id "accountId",l.group_id "groupId",l.status_code "statusCode",l.duration_ms "durationMs",l.error_code "errorCode",l.created_at "createdAt"`+where+" order by l.created_at desc,l.id desc limit $6 offset $7", append(args, r.num("limit", 50), r.num("offset", 0))...)
	for _, l := range logs {
		for k, v := range l {
			if v == nil {
				delete(l, k)
			}
		}
	}
	return object{"token": token, "logs": logs, "total": count}, err
}
