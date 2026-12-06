package weiboclient

import (
	"net/url"
	"strconv"
	"strings"
)

const postDigits = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"

// PostBID converts a decimal Weibo status MID into its compact base62 BID.
func PostBID(mid string) string {
	if mid == "" {
		return ""
	}
	var chunks []string
	for end := len(mid); end > 0; end -= 7 {
		start := end - 7
		if start < 0 {
			start = 0
		}
		n, err := strconv.ParseInt(mid[start:end], 10, 64)
		if err != nil {
			return ""
		}
		part := ""
		for {
			part = string(postDigits[n%62]) + part
			n /= 62
			if n == 0 {
				break
			}
		}
		if end > 7 {
			for len(part) < 4 {
				part = "0" + part
			}
		}
		chunks = append([]string{part}, chunks...)
	}
	return strings.Join(chunks, "")
}

// BIDToMID converts a compact base62 Weibo BID back into its canonical decimal MID.
func BIDToMID(bid string) string {
	if bid == "" {
		return ""
	}
	var chunks []string
	for end := len(bid); end > 0; end -= 4 {
		start := end - 4
		if start < 0 {
			start = 0
		}
		var v int64
		for i := start; i < end; i++ {
			idx := strings.IndexByte(postDigits, bid[i])
			if idx < 0 {
				return ""
			}
			v = v*62 + int64(idx)
		}
		if v > 9999999 {
			return ""
		}
		part := strconv.FormatInt(v, 10)
		if end > 4 {
			for len(part) < 7 {
				part = "0" + part
			}
		}
		chunks = append([]string{part}, chunks...)
	}
	mid := strings.Join(chunks, "")
	if DecimalID.MatchString(mid) && len(mid) <= 20 && PostBID(mid) == bid {
		return mid
	}
	return ""
}

// FileMSGetURL returns the authenticated Weibo upload API download URL for an FID.
func FileMSGetURL(fid string) string {
	escaped := strings.ReplaceAll(url.QueryEscape(fid), "+", "%20")
	return "https://upload.api.weibo.com/2/mss/msget?fid=" + escaped + "&source=" + WeiboSource
}
