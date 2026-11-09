# Domain language

## Application User

A person who registers with this application and authenticates with a username
and password. An Application User owns private application resources and may
have several concurrent browser sessions.

The first registered Application User has the `admin` role. Later registrations
have the `user` role. Both roles manage only their own resources. The `admin`
role additionally grants lifecycle authority over other Application Users:
create, rename, role/status changes, password reset and Browser Session
revocation. That authority does not make the administrator an owner of another
user's Weibo or notification resources.

## Browser Session

A revocable server-side login session belonging to one Application User. The
browser holds only an opaque HttpOnly cookie; the stored database row contains
the token hash, expiry and last-use metadata. WebSocket delivery revalidates
that stored session before sending private events, so logout, revocation and
expiry also terminate realtime access.

## Weibo Account

A saved Weibo login/profile controlled by one Application User. One Application
User may own multiple Weibo Accounts. A Weibo Account is globally exclusive in
the current model: it cannot simultaneously belong to two Application Users.

## Notification Channel

One configured Telegram bot or Discord application owned by an Application
User. Its secret credentials, targets, grants and monitoring rules are private
to that owner.

## Notification Target

A chat reachable through one Notification Channel. A target cannot be attached
to a different owner's channel or rule.

## Administrator Inbox

An explicitly configured private Telegram target on a Notification Channel.
It is the destination for scheduled AI summaries. Telegram cannot reveal the
BotFather creator, so the application never guesses this value: an owner-level
private `/bind` fills an empty inbox, or the owner selects an already registered
private target in the admin console. Group and channel targets are ineligible.

## AI Analysis Job

A durable, owner-scoped summary or question. The job stores its account/group,
calendar range and capability to use the Weibo send tool. Web jobs may opt into
that write capability; Telegram jobs are always read-only. PostgreSQL admission
enforces the running limit across all Viewer and Telegram worker processes.
Every execution has a persistent claim token and attempt count: stale workers
cannot overwrite a replacement worker, and a read-only worker cannot claim a
job that requires the Weibo send capability.

A write-start checkpoint is persisted under that claim before an external
message send. A marked job cannot automatically replay after failure or stale
recovery. If the send acknowledgement is lost, the current tool loop also
aborts; the user must check delivery before submitting another request.

## AI Summary Schedule Run

One logical local calendar day for an owner-scoped daily summary schedule.
Its stable identity is stored on the AI Analysis Job when the job is created,
so automatic recovery reuses even a terminal job after interrupted scheduler
bookkeeping. An explicit manual retry of a failed summary keeps the run but
detaches the old failed job in the same transaction, allowing a fresh analysis.
The old job and its failure remain available as history.

## AI Publication

A durable delivery subscription from one terminal AI Analysis Job to one
Telegram chat. It is claimed and retried independently of model execution, so a
slow or restarted Bot worker does not rerun the analysis. It shares the channel
delivery fence with ordinary notifications and checkpoints acknowledged text
chunks; only the chunk whose acknowledgement races a crash remains at-least-once.

## AI Prompt Profile

An owner-scoped, versioned untrusted focus overlay for scheduled or Telegram
summaries. It cannot replace locked policy, grant tools, or expand evidence;
deleting one clears live bindings while historical jobs retain its snapshot.

## Prompt Template Snapshot

The immutable template identifier/version and optional profile id/name/version
persisted when an AI Analysis Job is submitted. Runtime uses this snapshot
instead of rereading mutable profile data.

## Monitoring Rule

An Application User's rule that selects messages from that user's Weibo
Accounts and sends matches through that user's Notification Channel to one of
its Notification Targets.

## AI API Token

A revocable Bearer credential owned by one Application User. Calls made with
the token can read only resources owned by the same Application User and are
audited separately from Browser Session traffic.

## Bootstrap Administrator

The Bootstrap Administrator is the first registered user, receives the `admin`
role, and adopts pre-existing unowned data. In the supported intranet deployment
model, the first successful registration is serialized by a database row lock
and requires only the permanent username and password.

## User Lifecycle Administration

An administrator-only control plane for registered Application Users. It uses
soft disablement instead of deletion so owned resources and audit records keep
valid foreign keys. Disabling a user revokes Browser Sessions immediately and
prevents that user's AI API Tokens from authenticating. The acting administrator
cannot mutate their own lifecycle through this control plane.

## Group Message Count

An exact count of visible messages in one Weibo Account and group, including
system messages. A PostgreSQL trigger updates it in the same transaction as
message insertion, soft deletion, restoration or removal. Group listings and
realtime reconciliation read this summary; indexed timestamp lookups provide
range endpoints. It is derived data, never an ownership or authorization source.

## Quote Repair

Durable derived work that links a message's quote tree to archived source
messages. Acquisition commits the message, alert outbox, crawl coverage and
Quote Repair request atomically; it does not execute quote lookups. Matcher
processes bounded repair batches in separate transactions. Failed batches back
off and split into individual requests. A revision protects work re-enqueued
during repair, and a committed group quote revision lets Viewer refresh already
displayed replies without relying on Redis delivery.

## Export Execution

One Viewer process admits one export at a time, before loading its messages.
Large tabular serialization and rich document rendering run in cancellable
workers. Image downloads retain at most 64 MiB per export, with 10 MiB per PDF
image or 20 MiB per ZIP image; skipped images are reported in export metadata.
Export workers receive data and rendering configuration, never database handles
or account credentials. Closing the response or exceeding the time budget
cancels the work. Admission is per process, not a cluster-wide job queue.
