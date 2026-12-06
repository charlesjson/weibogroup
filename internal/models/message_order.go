package models

import (
	"fmt"
	"strings"
)

// MessageIDOrder is the archive ordering expression for the messages table aliased as m.
// It preserves arbitrary decimal precision and the legacy nonnumeric ordering.
const MessageIDOrder = `(CASE WHEN m.message_id<>'' AND translate(m.message_id,'0123456789','')='' THEN '0:'||lpad(length(coalesce(nullif(ltrim(m.message_id,'0'),''),'0'))::text,10,'0')||':'||coalesce(nullif(ltrim(m.message_id,'0'),''),'0') ELSE '1:'||m.message_id END)`

// MessageIDOrderFor substitutes an arbitrary column expression in place of m.message_id.
func MessageIDOrderFor(expr string) string {
	return strings.ReplaceAll(MessageIDOrder, "m.message_id", expr)
}

// MessageIDOrderKey computes the canonical sortable key matching MessageIDOrder.
func MessageIDOrderKey(id string) string {
	if id != "" {
		digits := true
		for i := 0; i < len(id); i++ {
			if id[i] < '0' || id[i] > '9' {
				digits = false
				break
			}
		}
		if digits {
			trimmed := strings.TrimLeft(id, "0")
			if trimmed == "" {
				trimmed = "0"
			}
			return fmt.Sprintf("0:%010d:%s", len(trimmed), trimmed)
		}
	}
	return "1:" + id
}
