package workerconfig

import (
	"embed"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

// Each row is an Intl-accepted name, optionally followed by a tab and its
// resolved IANA rules. The original spelling remains on Application.
//
//go:generate node ../../scripts/generate-intl-zones.mjs
//go:embed zone-names.txt
var zoneNames string

//go:embed icu-zones/SystemV/*
var supplementalZones embed.FS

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
	for line := range strings.Lines(zoneNames) {
		id, rule, mapped := strings.Cut(strings.TrimSuffix(line, "\n"), "\t")
		if strings.EqualFold(id, name) {
			if !mapped {
				rule = id
			}
			if strings.HasPrefix(rule, "SystemV/") {
				data, err := supplementalZones.ReadFile("icu-zones/" + rule)
				if err != nil {
					return nil, err
				}
				return time.LoadLocationFromTZData(rule, data)
			}
			return time.LoadLocation(rule)
		}
	}
	return nil, errors.New("invalid timezone")
}
