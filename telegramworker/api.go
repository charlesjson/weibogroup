package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	_ "github.com/breml/rootcerts"
)

type bot struct {
	ID                                                                                int
	Platform                                                                          string
	Owner, Label, Token, ApplicationID, Root, Locale, ProxyType, Host, User, Password string
	Port                                                                              int
}

func (b bot) platform() string {
	if b.Platform == "discord" {
		return "discord"
	}
	return "telegram"
}

type client struct {
	bot
	http     *http.Client
	endpoint string
}
type params = map[string]any
type apiError struct {
	Code        int
	Description string
	RetryAfter  int
}

func (e *apiError) Error() string { return e.Description }

func isParseEntitiesError(err error) bool {
	var ae *apiError
	return errors.As(err, &ae) && ae.Code == 400 && strings.Contains(strings.ToLower(ae.Description), "can't parse entities")
}

func isMessageNotModifiedError(err error) bool {
	var ae *apiError
	return errors.As(err, &ae) && ae.Code == 400 && strings.Contains(strings.ToLower(ae.Description), "message is not modified")
}

func buildProxyTransport(proxyType, host string, port int, user, password string) (*http.Transport, *url.URL) {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	var proxyURL *url.URL
	pt := strings.ToLower(strings.TrimSpace(proxyType))
	host = strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(host), "["), "]")
	if (pt == "http" || pt == "https" || pt == "socks5" || pt == "socks5h") && host != "" && port > 0 && port <= 65535 {
		u := url.URL{Scheme: pt, Host: net.JoinHostPort(host, strconv.Itoa(port))}
		if user != "" || password != "" {
			u.User = url.UserPassword(user, password)
		}
		proxyURL = &u
		tr.Proxy = http.ProxyURL(proxyURL)
	}
	return tr, proxyURL
}

func newClient(b bot) *client {
	tr, _ := buildProxyTransport(b.ProxyType, b.Host, b.Port, b.User, b.Password)
	root := strings.TrimRight(strings.TrimSpace(b.Root), "/")
	if root == "" {
		root = "https://api.telegram.org"
	}
	return &client{b, &http.Client{Transport: tr, Timeout: 65 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, root + "/bot" + b.Token + "/"}
}
func (c *client) call(ctx context.Context, method string, args params, out any) error {
	timeout := 30 * time.Second
	if method == "getUpdates" {
		timeout = 60 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	body, err := json.Marshal(args)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", c.endpoint+method, bytes.NewReader(body))
	if err != nil {
		return errors.New("invalid Telegram API endpoint")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return errors.New("Telegram request failed or timed out")
	}
	defer resp.Body.Close()
	var envelope struct {
		OK          bool
		Result      json.RawMessage
		ErrorCode   int `json:"error_code"`
		Description string
		Parameters  struct {
			Retry int `json:"retry_after"`
		}
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return &apiError{resp.StatusCode, fmt.Sprintf("Telegram HTTP %d: read failed", resp.StatusCode), 0}
	}
	if err := json.Unmarshal(data, &envelope); err != nil {
		return &apiError{resp.StatusCode, fmt.Sprintf("Telegram HTTP %d: invalid response", resp.StatusCode), 0}
	}
	if !envelope.OK || resp.StatusCode/100 != 2 {
		code := envelope.ErrorCode
		if code == 0 {
			code = resp.StatusCode
		}
		return &apiError{code, redactSecrets(envelope.Description, c.Token, c.Password), envelope.Parameters.Retry}
	}
	if out != nil {
		return json.Unmarshal(envelope.Result, out)
	}
	return nil
}

func (c *client) sendOrEditHTML(ctx context.Context, method, chat string, messageID int64, text string, reply int64, buttons [][]params) error {
	args := params{
		"chat_id":              chat,
		"text":                 text,
		"parse_mode":           "HTML",
		"link_preview_options": params{"is_disabled": true},
	}
	if messageID != 0 {
		args["message_id"] = messageID
	}
	if reply != 0 {
		args["reply_parameters"] = params{"message_id": reply, "allow_sending_without_reply": true}
	}
	if len(buttons) > 0 {
		args["reply_markup"] = params{"inline_keyboard": buttons}
	}
	err := c.call(ctx, method, args, nil)
	if isParseEntitiesError(err) {
		delete(args, "parse_mode")
		return c.call(ctx, method, args, nil)
	}
	return err
}

func (c *client) sendHTML(ctx context.Context, chat, text string, reply int64, buttons [][]params) error {
	return c.sendOrEditHTML(ctx, "sendMessage", chat, 0, text, reply, buttons)
}

func (c *client) editHTML(ctx context.Context, chat string, messageID int64, text string, buttons [][]params) error {
	return c.sendOrEditHTML(ctx, "editMessageText", chat, messageID, text, 0, buttons)
}

func (c *client) sendChatAction(ctx context.Context, chat, action string) error {
	actCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	return c.call(actCtx, "sendChatAction", params{"chat_id": chat, "action": action}, nil)
}
