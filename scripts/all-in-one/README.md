# WeiboGroup all-in-one

This bundle contains the WeiboGroup service binaries, the Electron desktop client, and a Docker Compose file for PostgreSQL and Redis.

## Requirements

- Docker Desktop or Docker Engine with Compose v2.
- About 2 GB of free disk space.

## Start

### Windows

Run `start.cmd`.

### Linux and macOS

Run:

```sh
./start.sh
```

The script starts PostgreSQL and Redis in Docker, applies database migrations, then starts the viewer, collector, matcher, analysis worker, and Telegram worker. Open the Electron client in the `electron` directory; it automatically connects to `http://127.0.0.1:8787/`.

On macOS, open `electron/WeiboGroup.app`. On Windows x86, the bundle uses Electron 43 because Electron 45 does not ship a 32-bit runtime.
