# LazyCat matcher outage — 2026-11-02

## Evidence (Asia/Shanghai)

- Deployment: `chestnut`, `chestnut.app.weibogroup`, version 1.0.18.
- 17:09:44: PostgreSQL reported backend PID 221 exiting with code 2 and
  terminated its other active backends. It became ready again at 17:11:49.
- 17:09:46: matcher logged `Connection terminated unexpectedly` and exited 1.
  Container restart policy was `no`; the other business containers were running.
- The viewer's internal `/health/ready` returned 200. The external URL returned
  the expected login-gateway 307; neither proves notification matching is alive.
- PostgreSQL cgroup `oom`/`oom_kill` counters were zero; the data filesystem
  had 802 GiB free. These observations do not explain the backend's exit code 2.
- Reading the host kernel log from the application container was denied
  (`dmesg: klogctl: Operation not permitted`); no host permission was changed.
- Restarting the old matcher restored it, but its initial reconciliation scanned
  historical data for several minutes before the first matching tick.

## Application cause and fix

The initial rule read, reconciliation and event claim were awaited outside the
periodic error handler. A startup disconnect therefore rejected `startMatcher`,
exited the process and left matching stopped even after PostgreSQL recovered.

Version 1.0.19 routes initial work through the same error handling as subsequent
5-second ticks. Reconciliation runs independently, with single-flight protection
and a full drain of both maintenance operations before a new reconciliation.
A slow integrity scan no longer prevents current events from being matched.

The LazyCat initializer supervises crashed child services, retrying after
2, 4, 8, 16 and then at most 30 seconds. A run lasting at least 60 seconds resets
the delay. Shutdown cancels retries and forwards SIGTERM/SIGINT; successful
intentional child exits are not restarted. Existing event claims, deduplication,
notification delivery and ownership boundaries are unchanged.

This repairs the application's response to database interruptions. It does not
establish why the PostgreSQL backend initially exited, or guarantee recovery
from a host, disk or container-runtime failure. If that database symptom repeats,
correlate the exact timestamp with the microserver's kernel and storage logs.

## Verification

`node --import tsx --test src/services/matcher-service.test.ts` reproduced three
startup failures with the incident's exact connection-terminated message before
the fix. All now pass; an additional case holds reconciliation open and verifies
that matching still progresses.

The focused suite passed 33 tests, including real PostgreSQL notification
repository cases and real subprocess supervisor cases. Typecheck, migration
metadata and LPK lint passed. No schema migration was added.

The packaged runtime passed asset, dependency, Chrome and XLSX/PDF checks. In an
isolated Docker network, killing the actual matcher child with SIGKILL caused
its initializer to launch a replacement after 2 seconds. Stopping the test
database produced failed ticks; restarting it restored successful rule refreshes
without restarting the container. SIGTERM stopped the initializer with exit 0.

The migration LPK has identical image blobs to the generic LPK; only migration
mode is fixed to true and the installation parameter form is omitted. Keep
`release/weibogroup-1.0.18-migration.lpk` for application rollback.
