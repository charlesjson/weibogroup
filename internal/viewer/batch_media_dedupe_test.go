package viewer

import (
	"fmt"
	"testing"
)

func TestDedupeHydratedMediaAssets(t *testing.T) {
	t.Run("collapses rotating signed video URLs and picks newest Expires", func(t *testing.T) {
		items := make([]object, 0, 37)
		for i := 1; i <= 37; i++ {
			exp := 1700000000 + i*60
			if i == 37 {
				// Simulate a lower Expires on the last row so we test Expires precedence explicitly,
				// or higher on row 36.
				exp = 1700000000 + 10
			}
			items = append(items, object{
				"assetType": "video",
				"assetKey":  fmt.Sprintf("k-%d", i),
				"url":       fmt.Sprintf("https://f.video.weibocdn.com/o0/clip.mp4?label=mp4_hd&media_id=9001&Expires=%d&ssig=sig%d&KID=unistore,video", exp, i),
				"title":     "",
			})
		}
		items[0]["title"] = "Video Clip"
		items[0]["metadata"] = object{
			"thumbnailUrl":    "https://wx1.sinaimg.cn/poster.jpg",
			"videoPageUrl":    "http://t.cn/AXClip",
			"durationSeconds": 42,
		}

		deduped := dedupeHydratedMediaAssets(items)
		if len(deduped) != 1 {
			t.Fatalf("expected 1 deduped video, got %d", len(deduped))
		}
		wantURL := fmt.Sprintf("https://f.video.weibocdn.com/o0/clip.mp4?label=mp4_hd&media_id=9001&Expires=%d&ssig=sig%d&KID=unistore,video", 1700000000+36*60, 36)
		if deduped[0]["url"] != wantURL {
			t.Fatalf("expected URL from highest Expires (poll 36), got %v", deduped[0]["url"])
		}
		if deduped[0]["title"] != "Video Clip" {
			t.Fatalf("expected preserved title, got %v", deduped[0]["title"])
		}
		meta := obj(deduped[0]["metadata"])
		if meta["thumbnailUrl"] != "https://wx1.sinaimg.cn/poster.jpg" || meta["videoPageUrl"] != "http://t.cn/AXClip" {
			t.Fatalf("expected preserved metadata, got %+v", meta)
		}
	})

	t.Run("prefers non-HEVC H.264 over HEVC while merging metadata", func(t *testing.T) {
		items := []object{
			{
				"assetType": "video",
				"assetKey":  "hevc-first",
				"url":       "https://f.video.weibocdn.com/o0/v1.mp4?label=mp4_720p_hevc&template=1280x720.25.0&media_id=8888&Expires=1700009999&ssig=a",
				"metadata": object{
					"thumbnailUrl": "https://wx1.sinaimg.cn/thumb.jpg",
				},
			},
			{
				"assetType": "video",
				"assetKey":  "h264-second",
				"url":       "https://f.video.weibocdn.com/o0/v2.mp4?label=mp4_hd&template=854x480.25.0&media_id=8888&Expires=1700001000&ssig=b",
				"metadata": object{
					"videoPageUrl": "https://video.weibo.com/show?fid=1034:8888",
				},
			},
		}

		deduped := dedupeHydratedMediaAssets(items)
		if len(deduped) != 1 {
			t.Fatalf("expected 1 deduped video, got %d", len(deduped))
		}
		if deduped[0]["assetKey"] != "h264-second" {
			t.Fatalf("expected non-HEVC variant to win, got %v", deduped[0]["assetKey"])
		}
		meta := obj(deduped[0]["metadata"])
		if meta["thumbnailUrl"] != "https://wx1.sinaimg.cn/thumb.jpg" || meta["videoPageUrl"] != "https://video.weibo.com/show?fid=1034:8888" {
			t.Fatalf("expected merged metadata on winner, got %+v", meta)
		}
	})

	t.Run("keeps distinct videos separate and avoids false 265 HEVC matches", func(t *testing.T) {
		items := []object{
			{
				"assetType": "video",
				"assetKey":  "v1",
				"url":       "https://g.us.sinaimg.cn/o0/26512345.mp4?Expires=100&ssig=a",
			},
			{
				"assetType": "video",
				"assetKey":  "v2",
				"url":       "https://g.us.sinaimg.cn/o0/other999.mp4?Expires=200&ssig=b",
			},
		}
		if isHEVCVideoURL(txt(items[0]["url"])) {
			t.Fatalf("expected numeric ID containing 265 not to be detected as HEVC")
		}
		deduped := dedupeHydratedMediaAssets(items)
		if len(deduped) != 2 {
			t.Fatalf("expected 2 distinct videos to remain, got %d", len(deduped))
		}
	})
}
