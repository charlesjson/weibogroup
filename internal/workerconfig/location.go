package workerconfig

import (
	_ "embed"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

// ICU matches registered zone names case-insensitively. Keep the spelling
// from the config on Application, and resolve rules using Go's IANA data.
//
//go:generate sh -c "unzip -Z1 $GOROOT/lib/time/zoneinfo.zip | LC_ALL=C sort > zone-names.txt"
//go:embed zone-names.txt
var zoneNames string

var fixedOffset = regexp.MustCompile(`^([+-])([0-9]{2})(?::?([0-9]{2}))?$`)

func (cfg Application) Location() (*time.Location, error) {
	name := cfg.Timezone
	if m := fixedOffset.FindStringSubmatch(name); m != nil {
		h, _ := strconv.Atoi(m[2])
		minute, _ := strconv.Atoi(m[3])
		if h < 24 && minute < 60 {
			seconds := h*3600 + minute*60
			if m[1] == "-" {
				seconds = -seconds
			}
			return time.FixedZone(name, seconds), nil
		}
	}
	for canonical := range strings.Lines(zoneNames) {
		canonical = strings.TrimSpace(canonical)
		if strings.EqualFold(canonical, name) {
			return time.LoadLocation(canonical)
		}
	}
	return nil, errors.New("invalid timezone")
}
