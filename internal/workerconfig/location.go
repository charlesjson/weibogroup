package workerconfig

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"weibogroup/internal/jsvalue"
)

// Each row is an Intl-accepted name and, for aliases, its resolved rule.
//
//go:generate node ../../scripts/generate-intl-zones.mjs
//go:embed zone-names.txt
var zoneNames string

//go:embed intl-zones.zip
var intlZones []byte

var ruleArchive = sync.OnceValues(func() (*zip.Reader, error) {
	return zip.NewReader(bytes.NewReader(intlZones), int64(len(intlZones)))
})
var fixedOffset = regexp.MustCompile(`^([+−-])([0-9]{2})(?::?([0-9]{2}))?$`)

func (cfg Application) Location() (*time.Location, error) {
	name := jsvalue.Trim(cfg.Timezone)
	if m := fixedOffset.FindStringSubmatch(name); m != nil {
		h, _ := strconv.Atoi(m[2])
		minute, _ := strconv.Atoi(m[3])
		if h < 24 && minute < 60 {
			seconds := h*3600 + minute*60
			if m[1] != "+" {
				seconds = -seconds
			}
			sign := "+"
			if seconds < 0 {
				sign = "-"
			}
			return time.FixedZone(fmt.Sprintf("%s%02d:%02d", sign, h, minute), seconds), nil
		}
	}
	// ICU matches binary ASCII identifiers without Unicode case folding.
	for i := range len(name) {
		if name[i] >= 0x80 {
			return nil, errors.New("invalid timezone")
		}
	}
	for line := range strings.Lines(zoneNames) {
		id, rule, mapped := strings.Cut(strings.TrimSuffix(line, "\n"), "\t")
		if strings.EqualFold(id, name) {
			if !mapped {
				rule = id
			}
			archive, err := ruleArchive()
			if err != nil {
				return nil, err
			}
			data, err := fs.ReadFile(archive, rule)
			if err != nil {
				return nil, err
			}
			return time.LoadLocationFromTZData(rule, data)
		}
	}
	return nil, errors.New("invalid timezone")
}
