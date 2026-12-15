#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const image = process.argv[2];
if (!image) throw new Error('Specify the built runtime image');

const check = String.raw`
set -eu
test -s /etc/ssl/certs/ca-certificates.crt
for bin in weibogroup-viewer weibogroup-collector weibogroup-migrate weibogroup-lazycat-init; do
  test -x "/app/bin/$bin"
done
test -f /app/public/index.html
test -f /app/assets/viewer-docs/openapi.json
for dir in src frontend scripts tests .git backups node_modules; do
  if [ -e "/app/$dir" ]; then
    echo "Unexpected directory/path in runtime: /app/$dir" >&2
    exit 1
  fi
done
if find /app -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.vue' -o -name '*.map' \) | grep -q .; then
  echo "Unexpected source or map file in runtime" >&2
  exit 1
fi
echo "PASS: pure-Go LazyCat runtime binaries, assets, and TLS roots"
`;

execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--entrypoint',
    'sh',
    image,
    '-c',
    check,
  ],
  { stdio: 'inherit' },
);
