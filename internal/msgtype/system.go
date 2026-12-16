package msgtype

import (
	"regexp"
	"strings"
)

var (
	recallLangRE    = regexp.MustCompile(`(?i)(?:撤回[\s\S]{0,20}消息|\brecall(?:ed)?\b)`)
	lifecycleLangRE = regexp.MustCompile(`(?:加入|退出|离开|移出|禁言|管理员|群主).*(?:群|成员|消息)`)
	systemCodes     = map[int]bool{322: true, 323: true, 324: true, 333: true, 335: true, 337: true, 338: true, 339: true, 344: true, 499: true}
)

// IsRecallNotice reports whether the given message type and text fragments represent a recall notice.
func IsRecallNotice(msgType *int, parts ...string) bool {
	if msgType == nil || (*msgType != 331 && *msgType != 344) {
		return false
	}
	for _, p := range parts {
		if recallLangRE.MatchString(p) {
			return true
		}
	}
	return false
}

func isFansGroupSender(senderUID, senderName, profileURL string) bool {
	return senderUID == "5394206608" || senderName == "粉丝群" || profileURL == "fansgroups"
}

// ClassifySystemNotice determines whether a raw Weibo group message is a system notice or regular user message.
func ClassifySystemNotice(senderUID, senderName string, msgType, subType *int, content string, raw map[string]any) (isSystem bool, messageKind string) {
	fromUser, _ := raw["from_user"].(map[string]any)
	if senderUID == "" {
		senderUID = asStr(raw["from_uid"])
		if senderUID == "" && fromUser != nil {
			senderUID = asStr(fromUser["id"])
		}
	}
	if senderName == "" && fromUser != nil {
		senderName = asStr(fromUser["screen_name"])
		if senderName == "" {
			senderName = asStr(fromUser["name"])
		}
	}
	profileURL := ""
	if fromUser != nil {
		profileURL = asStr(fromUser["profile_url"])
	}
	fansBot := isFansGroupSender(senderUID, senderName, profileURL)
	template := asStr(raw["template"])
	contentTemplate := asStr(raw["content_template"])

	typeIsSystem := msgType != nil && systemCodes[*msgType]
	isRecall := IsRecallNotice(msgType, content, template, contentTemplate)
	if msgType != nil && *msgType == 331 {
		isRecall = true
	}
	hasLifecycle := lifecycleLangRE.MatchString(content) || lifecycleLangRE.MatchString(template) || lifecycleLangRE.MatchString(contentTemplate)

	if isRecall || (typeIsSystem && (template != "" || contentTemplate != "" || fansBot || fromUser == nil || hasLifecycle)) {
		hasRealSender := !fansBot && senderUID != "" && fromUser != nil
		if hasRealSender && msgType != nil && *msgType == 322 && !hasLifecycle && template == "" && contentTemplate == "" {
			return false, "user_message"
		}
		return true, "system_notice"
	}

	if fansBot && (template != "" || contentTemplate != "" || strings.Contains(content, "谨防诈骗") || (subType != nil && *subType == 104)) {
		return true, "system_notice"
	}
	return false, "user_message"
}
