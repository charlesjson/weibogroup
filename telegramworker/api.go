package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	_ "github.com/breml/rootcerts"
	tgbot "github.com/go-telegram/bot"
	tgmodels "github.com/go-telegram/bot/models"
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
	http *http.Client
	tg   *tgbot.Bot
	root string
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

const (
	telegramSendTimeout = 10 * time.Second
	telegramPollTimeout = 65 * time.Second
	telegramCallTimeout = 30 * time.Second
)

type httpStatusSlot struct {
	code int
}

type httpStatusKey struct{}

type trackingHTTPClient struct {
	client *http.Client
}

func (t trackingHTTPClient) Do(req *http.Request) (*http.Response, error) {
	resp, err := t.client.Do(req)
	if resp != nil {
		if slot, ok := req.Context().Value(httpStatusKey{}).(*httpStatusSlot); ok {
			slot.code = resp.StatusCode
		}
	}
	return resp, err
}

func buildProxyTransport(proxyType, host string, port int, user, password string) (*http.Transport, *url.URL) {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	tr.MaxIdleConnsPerHost = 16
	tr.IdleConnTimeout = 5 * time.Minute
	tr.TLSHandshakeTimeout = 5 * time.Second
	tr.DialContext = (&net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}).DialContext
	tr.HTTP2 = &http.HTTP2Config{
		SendPingTimeout: 15 * time.Second,
		PingTimeout:     5 * time.Second,
	}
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

func newClientWithTransport(b bot, tr http.RoundTripper, timeout time.Duration) *client {
	root := strings.TrimRight(strings.TrimSpace(b.Root), "/")
	if root == "" {
		root = "https://api.telegram.org"
	}
	httpClient := &http.Client{
		Transport:     tr,
		Timeout:       timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	var tg *tgbot.Bot
	if strings.TrimSpace(b.Token) != "" {
		tg, _ = tgbot.New(
			b.Token,
			tgbot.WithServerURL(root),
			tgbot.WithHTTPClient(timeout, trackingHTTPClient{client: httpClient}),
			tgbot.WithSkipGetMe(),
			tgbot.WithErrorsHandler(func(error) {}),
		)
	}
	return &client{
		bot:  b,
		http: httpClient,
		tg:   tg,
		root: root,
	}
}

func newClient(b bot) *client {
	tr, _ := buildProxyTransport(b.ProxyType, b.Host, b.Port, b.User, b.Password)
	return newClientWithTransport(b, tr, telegramSendTimeout)
}

func (c *client) newPollBot(initialOffset int64, handler tgbot.HandlerFunc, errHandler tgbot.ErrorsHandler) (*tgbot.Bot, error) {
	if strings.TrimSpace(c.Token) == "" {
		return nil, &apiError{404, "bot not found or disabled", 0}
	}
	return tgbot.New(
		c.Token,
		tgbot.WithServerURL(c.root),
		// go-telegram/bot sends timeout = int((pollTimeout - 1s).Seconds()) = 45s
		tgbot.WithHTTPClient(46*time.Second, trackingHTTPClient{client: c.http}),
		tgbot.WithSkipGetMe(),
		tgbot.WithInitialOffset(initialOffset),
		tgbot.WithWorkers(1),
		tgbot.WithNotAsyncHandlers(),
		tgbot.WithDefaultHandler(handler),
		tgbot.WithErrorsHandler(errHandler),
	)
}

func (c *client) ensureBot() (*tgbot.Bot, error) {
	if c.tg == nil {
		return nil, &apiError{404, "bot not found or disabled", 0}
	}
	return c.tg, nil
}

func (c *client) callCtx(ctx context.Context, timeout time.Duration) (context.Context, *httpStatusSlot, context.CancelFunc) {
	slot := &httpStatusSlot{}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	return context.WithValue(cctx, httpStatusKey{}, slot), slot, cancel
}

func (c *client) mapError(err error, httpStatus int) error {
	if err == nil {
		return nil
	}
	var tmr *tgbot.TooManyRequestsError
	if errors.As(err, &tmr) {
		return &apiError{
			Code:        http.StatusTooManyRequests,
			Description: redactSecrets(tmr.Message, c.Token, c.Password),
			RetryAfter:  tmr.RetryAfter,
		}
	}
	var mig *tgbot.MigrateError
	if errors.As(err, &mig) {
		return &apiError{
			Code:        http.StatusBadRequest,
			Description: redactSecrets(mig.Message, c.Token, c.Password),
		}
	}
	switch {
	case errors.Is(err, tgbot.ErrorBadRequest):
		return &apiError{Code: http.StatusBadRequest, Description: redactSecrets(err.Error(), c.Token, c.Password)}
	case errors.Is(err, tgbot.ErrorUnauthorized):
		return &apiError{Code: http.StatusUnauthorized, Description: redactSecrets(err.Error(), c.Token, c.Password)}
	case errors.Is(err, tgbot.ErrorForbidden):
		return &apiError{Code: http.StatusForbidden, Description: redactSecrets(err.Error(), c.Token, c.Password)}
	case errors.Is(err, tgbot.ErrorNotFound):
		return &apiError{Code: http.StatusNotFound, Description: redactSecrets(err.Error(), c.Token, c.Password)}
	case errors.Is(err, tgbot.ErrorConflict):
		return &apiError{Code: http.StatusConflict, Description: redactSecrets(err.Error(), c.Token, c.Password)}
	}
	if httpStatus > 0 {
		return &apiError{Code: httpStatus, Description: redactSecrets(err.Error(), c.Token, c.Password)}
	}
	return errors.New("Telegram request failed or timed out")
}

func toInlineKeyboard(buttons [][]tgmodels.InlineKeyboardButton) *tgmodels.InlineKeyboardMarkup {
	if len(buttons) == 0 {
		return nil
	}
	return &tgmodels.InlineKeyboardMarkup{InlineKeyboard: buttons}
}

func (c *client) getMe(ctx context.Context) (*tgmodels.User, error) {
	b, err := c.ensureBot()
	if err != nil {
		return nil, err
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramCallTimeout)
	defer cancel()
	me, err := b.GetMe(cctx)
	if err != nil {
		return nil, c.mapError(err, slot.code)
	}
	return me, nil
}

func (c *client) deleteWebhook(ctx context.Context, dropPending bool) error {
	b, err := c.ensureBot()
	if err != nil {
		return err
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramCallTimeout)
	defer cancel()
	_, err = b.DeleteWebhook(cctx, &tgbot.DeleteWebhookParams{
		DropPendingUpdates: dropPending,
	})
	return c.mapError(err, slot.code)
}

func (c *client) setMyCommands(ctx context.Context, commands []tgmodels.BotCommand, languageCode string) error {
	b, err := c.ensureBot()
	if err != nil {
		return err
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramCallTimeout)
	defer cancel()
	_, err = b.SetMyCommands(cctx, &tgbot.SetMyCommandsParams{
		Commands:     commands,
		LanguageCode: languageCode,
	})
	return c.mapError(err, slot.code)
}

func (c *client) getChat(ctx context.Context, chatID string) (*tgmodels.ChatFullInfo, error) {
	b, err := c.ensureBot()
	if err != nil {
		return nil, err
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramCallTimeout)
	defer cancel()
	chat, err := b.GetChat(cctx, &tgbot.GetChatParams{ChatID: chatID})
	if err != nil {
		return nil, c.mapError(err, slot.code)
	}
	return chat, nil
}

func (c *client) deleteMessage(ctx context.Context, chatID string, messageID int64) error {
	b, err := c.ensureBot()
	if err != nil {
		return err
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramCallTimeout)
	defer cancel()
	_, err = b.DeleteMessage(cctx, &tgbot.DeleteMessageParams{
		ChatID:    chatID,
		MessageID: int(messageID),
	})
	return c.mapError(err, slot.code)
}

func (c *client) answerCallbackQuery(ctx context.Context, callbackID, text string, showAlert bool) error {
	b, err := c.ensureBot()
	if err != nil {
		return err
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramCallTimeout)
	defer cancel()
	_, err = b.AnswerCallbackQuery(cctx, &tgbot.AnswerCallbackQueryParams{
		CallbackQueryID: callbackID,
		Text:            text,
		ShowAlert:       showAlert,
	})
	return c.mapError(err, slot.code)
}

func (c *client) sendHTML(ctx context.Context, chat, text string, reply int64, buttons [][]tgmodels.InlineKeyboardButton) error {
	b, err := c.ensureBot()
	if err != nil {
		return err
	}
	req := &tgbot.SendMessageParams{
		ChatID:             chat,
		Text:               text,
		ParseMode:          tgmodels.ParseModeHTML,
		LinkPreviewOptions: &tgmodels.LinkPreviewOptions{IsDisabled: tgbot.True()},
	}
	if reply != 0 {
		req.ReplyParameters = &tgmodels.ReplyParameters{
			MessageID:                int(reply),
			AllowSendingWithoutReply: true,
		}
	}
	if kb := toInlineKeyboard(buttons); kb != nil {
		req.ReplyMarkup = kb
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramSendTimeout)
	_, err = b.SendMessage(cctx, req)
	cancel()
	err = c.mapError(err, slot.code)
	if isParseEntitiesError(err) {
		req.ParseMode = ""
		cctx2, slot2, cancel2 := c.callCtx(ctx, telegramSendTimeout)
		_, err = b.SendMessage(cctx2, req)
		cancel2()
		return c.mapError(err, slot2.code)
	}
	return err
}

func (c *client) editHTML(ctx context.Context, chat string, messageID int64, text string, buttons [][]tgmodels.InlineKeyboardButton) error {
	b, err := c.ensureBot()
	if err != nil {
		return err
	}
	req := &tgbot.EditMessageTextParams{
		ChatID:             chat,
		MessageID:          int(messageID),
		Text:               text,
		ParseMode:          tgmodels.ParseModeHTML,
		LinkPreviewOptions: &tgmodels.LinkPreviewOptions{IsDisabled: tgbot.True()},
	}
	if kb := toInlineKeyboard(buttons); kb != nil {
		req.ReplyMarkup = kb
	}
	cctx, slot, cancel := c.callCtx(ctx, telegramCallTimeout)
	_, err = b.EditMessageText(cctx, req)
	cancel()
	err = c.mapError(err, slot.code)
	if isParseEntitiesError(err) {
		req.ParseMode = ""
		cctx2, slot2, cancel2 := c.callCtx(ctx, telegramCallTimeout)
		_, err = b.EditMessageText(cctx2, req)
		cancel2()
		return c.mapError(err, slot2.code)
	}
	return err
}

func (c *client) sendChatAction(ctx context.Context, chat string, action tgmodels.ChatAction) error {
	b, err := c.ensureBot()
	if err != nil {
		return err
	}
	cctx, slot, cancel := c.callCtx(ctx, 2*time.Second)
	defer cancel()
	_, err = b.SendChatAction(cctx, &tgbot.SendChatActionParams{
		ChatID: chat,
		Action: action,
	})
	return c.mapError(err, slot.code)
}
