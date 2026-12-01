# Relays

## Purpose

Consumes the facts declared by the installed realtime contract and sends bounded,
recipient-authorized task, comment, personal and status message invalidations. Connection owns
socket sessions and rooms.

## Public entry points

| Entry point | Consumers |
| ----------- | --------- |
| None        | None      |

## Owned data

None. Connection keeps expiring socket registrations and invalidation fences in Redis.

## API

The Socket.IO `change` packet follows `asyncapi/realtime-gateway.yaml`. A task packet carries
only a stable task ID and changed field names. A comment packet carries only task and comment IDs.

## Events consumed

Session revocation and organization switches, membership removal and role changes, space and list
visibility and deletion, task creation, update, status, archive, unarchive, trash, restore and purge, and comment creation use the
individual versioned durables in the published realtime contract.

Organization's `organization.ownership-transferred.v1` changes two memberships at once: the new
owner becomes `owner` and the previous owner becomes `admin`, each with its own
`membershipVersion`. The handler applies each of them as a `member.role-changed.v1` of that version,
but fences both before closing any socket: first the membership marker in Redis of the previous
owner (the privilege reduction), then that of the new owner, each recording the role and keeping
the greatest version. Only then does Connection close, for each membership in the same order, its
sockets in that organization whose registration no longer matches. A slow or failed cleanup thus
never leaves the former owner with owner authority: from the fence on, an old registration, room
join or delivery is refused. Every cleanup is attempted, and the first failure is rethrown for
redelivery, which finds the fences in place and completes the cleanup. The members reconnect with
their new roles; a ticket still carrying the old role is refused. A redelivery, a repeated fact,
or a version a later role change or removal already passed changes no marker and closes nothing.
`member.role-changed.v1` keeps fencing then closing its single membership. No browser notice is sent, as for
role changes. The handler reads the fact with the organization-service validator of the installed
contracts: `asyncapi/realtime-gateway.yaml` of `@cadenway/contracts` 0.51.0 does not list this
channel yet, and the organization-service contract plans to add it there with this handler.

Its durable, `relay-organization-ownership-transferred`, reads the whole retained history like
`relay-member-role-changed`, uses the extended invalidation redelivery schedule and, once
enabled, gates admission with the other authorization invalidation durables. It starts only when
`REALTIME_OWNERSHIP_TRANSFERS_ENABLED` is enabled. Roll it out in two steps:

1. Grant the durable to the realtime identity and add its two advisory subjects to the
   `REALTIME_AUTHORIZATION_ADVISORIES` latch:
   `$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.EVENTS.realtime-gateway__relay-organization-ownership-transferred`
   and the same with `MSG_TERMINATED`. Replicas without the durable keep admitting: each replica
   requires the latch to cover the subjects of its own gating durables and tolerates others
   (`subjectMatch: 'covers'`).
2. Enable the switch. A replica with the durable keeps admission closed while the latch lacks its
   subjects.

Enable it on every environment before organization-service accepts transfers of ownership.

Task creation, archive, unarchive, trash and restore send `list.tasks-changed.v1` to the
fact's list; an update with a different `previousListId` sends it to the former list. These
notices have durables of their own, never shared with an authorization invalidation, so a notice
that keeps failing never latches the advisory that closes admission:
`realtime-gateway__relay-task-created`, `realtime-gateway__relay-task-archived`,
`realtime-gateway__relay-task-unarchived`, `realtime-gateway__relay-task-restored`,
`realtime-gateway__relay-task-trashed-list` and `realtime-gateway__relay-task-moved-list` (the
last two beside the `relay-task-trashed` and `relay-task-updated` invalidations). The notice
contains only `{ listId }`, the browser protocol version and a UUID v5 derived from the fact ID.
Each candidate must pass current list room authorization and an unchanged session and visibility
fence; unavailable decisions reject the attempt for redelivery. These six durables start with
`deliverPolicy: new` when first created; changing the setting does not reposition an existing
durable. They use the extended invalidation redelivery schedule (32 deliveries with delays up to
one hour). From the second delivery of a fact on, Connection records each socket served in a
Redis set per notice, kept 24 hours, so a later redelivery skips completed handoffs; a first
delivery records nothing, so the sets exist only for retried facts. Sockets served again (by the
first redelivery, or after the 24 hours) are deduplicated by clients through the notice id. Recording follows emission on the owning replica and is best-effort; the owning replica emits in
order and disconnects a socket that falls too far behind (see the Connection module). List decisions are shared per session, session version, role and visibility fence within a fact, while each
socket retains its own fence through delivery. A failed handoff stops when the fence is absent or
unchanged and retries authorization only when it moved.

The seven Git branch, pull request, reopen, checks and link update facts produce
`git.links-changed.v1` notices.
Each notice carries only the current authorized task ID and uses browser protocol version 1.
The Git durables start with `deliverPolicy: new` when first created, so a first deployment does
not replay retained Git history; an existing durable keeps its position. The Git subscriptions start only when `REALTIME_GIT_RELAYS_ENABLED` is enabled after the
broker grants the realtime identity access to their durable consumers.

Notification's `notification.created.v1` and `reminder.due.v1` produce personal notices of the
same names, with the producer ID, time and version. An inbox notice has empty data; a reminder
notice carries only the reminder and task IDs. The handler reads them with the notification-service
validators of the installed contracts. The realtime contract declares these subscriptions from
`@cadenway/contracts` 0.40.0 with the same payload schemas; 0.39.0 already ships the validators.
The two durables, `relay-notification-created` and `relay-reminder-due`,
start only when `REALTIME_PERSONAL_NOTICES_ENABLED` is enabled after the broker grants them.

Identity's `user.status-message-changed.v1`, a fact about an account outside any organization
(`organizationId: null`), produces two notices. Each ready connection authenticated as the fact's
`userId`, in every organization and whatever its role, receives `user.status-message-changed.v1`
through its own `member:<memberId>` room, with the producer ID, time and version and empty data.
Then the relay pages Organization's `GET /internal/v1/users/{userId}/memberships`, signed as the
system actor `realtime-gateway` without an organization, and sends to `org:<organizationId>` of
each listed organization `member.status-message-changed.v1` with only `{ memberId }`, the account's
membership there. Its ID is the UUID v5 of
`urn:cadenway:member.status-message-changed.v1:<organizationId>:<fact id>` in the URL namespace,
so it is stable across redeliveries and differs from the personal notice. Only owner, admin and
member connections of that organization receive it; guests do not. The handler reads the fact with
the generated realtime validator and never forwards the message text. Its durable,
`relay-user-status-message-changed`, starts with `deliverPolicy: new` when first created and uses
the default redelivery schedule. It starts only when `REALTIME_STATUS_MESSAGE_RELAYS_ENABLED` is
enabled after the broker grants it and Organization serves the memberships route. Keep it off
until every replica runs this build: the personal lookup reads only `account:<userId>`, which a
previous-build replica does not join, so its sockets would miss the notice. The loss is volatile;
clients read the message again on reconnect. Inbox and reminder lookups read both account index
names during the same period (see the Connection module).

## Invariants

- A personal notice reaches only the ready connections authenticated as the fact's account in the
  fact's organization, through each connection's own `member:<memberId>` room. Each delivery
  checks the captured session, membership and visibility fence, then Task's current visibility of
  the subject as that account. Connections of the same session and role at the same fence share
  one decision. A subjectless inbox fact needs only the fence. A hidden subject or a missing
  membership withholds the notice; an unavailable decision fails the attempt for broker
  redelivery. A publication refused because the visibility epoch moved is authorized again at the
  new fence, up to three times before the attempt fails for redelivery.

- A status message notice reaches the account's connections only through the account index
  joined at handshake from the redeemed ticket, never from a client-sent ID, and an organization
  notice reaches only the owner, admin and member connections of the organization it names. Each
  delivery captures the session, membership and visibility fence first and Redis checks it at
  publication; a moved fence is captured again up to three times before the attempt fails. No
  ready connection completes the fact. An unavailable connection lookup, membership page, room
  page or fence check fails the attempt for broker redelivery; receivers ignore a repeated notice
  by its version. A membership cursor that repeats fails the attempt instead of looping.

- Each candidate socket is scoped to the producer organization and checked against a live session,
  a current Task visibility proof, matching task placement and an unchanged Redis fence.
- Task updates reach task and list subscribers once per socket. Comments reach task subscribers.
- Space, list and task placement changes advance the tenant visibility fence to reject in-flight
  proofs. Only sockets with an older subscription to the changed resource need to reconnect.
- Task trash and purge advance the tenant visibility fence and reconcile only the affected task
  subscriptions. A delayed trash fact keeps restored task subscriptions with current Task proof.
- A delayed fact whose task has moved is omitted without removing a still-authorized subscription.
- An unavailable visibility check fails the delivery for broker retry; no producer payload or
  hidden task content enters a broad organization room.
- The socket admission gate closes on broker or consumer unavailability. It reopens after the
  current broker connection confirms that the authorization invalidation durables have caught up
  and the persistent advisory stream, which must capture the terminal advisories of at least those
  durables, is empty. Each replica checks the stream continuously and
  closes existing transports if the stream is unavailable, has a terminal advisory, or the last
  successful probe is stale. The advisory remains until an operator reconciles the authorities.
- Each relay processes at most eight recipient checks concurrently. Within each delivery batch,
  sockets of the same account, role and visibility fence share a successful Task proof.

## Transactions

The gateway owns no database transaction. Connection performs Redis fencing before transport
operations. JetStream redelivery can repeat an invalidation. Browsers deduplicate notices by ID.

## Decisions

Resource fences use the space and list returned by Task at subscription time. A move invalidates
the task subscription so the next join records its current placement. Task's current proof must
still match the producer's space and list before a relay is delivered.
With paged discovery enabled, each replica returns one bounded page of ready recipients to Connection.
The relay processes a page before requesting the next, so a large room cannot require one full-cluster
socket snapshot per notice. A missing page or invalid acknowledgement fails the broker attempt. Notices are not
replayed after a disconnection, and clients must refresh affected resources through the API after
they reconnect.
