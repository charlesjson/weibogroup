FROM alpine:3.22

RUN apk add --no-cache ca-certificates chromium ffmpeg font-noto-cjk tzdata \
    && addgroup -g 1000 -S weibogroup \
    && adduser -u 1000 -S -G weibogroup weibogroup \
    && mkdir -p /app/data /app/profiles /app/run/analysis \
    && chown 1000:1000 /app/data /app/profiles /app/run/analysis

WORKDIR /app
COPY bin/ /app/bin/
COPY public/ /app/public/
COPY viewer-docs/ /app/dist/viewer-docs/
COPY config.yaml /app/config/config.yaml
COPY compose.yaml /app/compose.yaml

ENV TZ=Asia/Shanghai \
    WEIBOGROUP_EDITION=standalone \
    WEIBO_CHAT_CONFIG=/app/config/config.yaml \
    WEIBO_PROFILES_DIR=/app/profiles \
    WEIBO_BROWSER_BIN=/usr/bin/chromium-browser

USER 1000:1000
EXPOSE 8787
CMD ["/app/bin/weibogroup-viewer", "-host", "0.0.0.0", "-groups", "identity,account-management,read-state,history-control,chat-write,notification-rules,notification-targets,notification-admin,message-management,exports,semantic-search,ai,read-post,realtime,media,health,docs,static,directory,history,messages,unread"]
