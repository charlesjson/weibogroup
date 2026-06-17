#!/bin/sh
# 生成自签证书用于开发/内网测试
# 生产环境请替换为 Let's Encrypt 或正式证书

set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
CERT_DIR="$DIR/certs"

mkdir -p "$CERT_DIR"

# 生成自签证书（有效期 10 年）
openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
    -keyout "$CERT_DIR/server.key" \
    -out    "$CERT_DIR/server.crt" \
    -subj   "/CN=localhost/O=WeiboGroup Dev/C=CN"

chmod 600 "$CERT_DIR/server.key"

echo "✅ 自签证书已生成:"
echo "   cert: $CERT_DIR/server.crt"
echo "   key:  $CERT_DIR/server.key"
echo ""
echo "   浏览器会提示不安全，这是正常的。公网部署请使用正式证书。"
