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
