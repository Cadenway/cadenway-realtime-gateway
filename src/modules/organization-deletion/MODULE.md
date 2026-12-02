# Organization deletion

## Purpose

Applies the deletion of an organization to the gateway, as the `x-consumers` entry of
`cadenway-realtime-gateway` in `asyncapi/organization-service.yaml` of `@cadenway/contracts` 0.56.0
asks: record the scheduling and the cancellation by `deletionSequence`, and at the final deletion
drop the presence and rooms of the organization and keep a tombstone. Everything runs behind
`REALTIME_ORGANIZATION_DELETION_ENABLED` (default `false`).

## Public entry points

| Entry point | Consumers |
| ----------- | --------- |
| None        | None      |

## Owned data

Redis only, the gateway's sole store:

- `realtime:organization-deletion:<organizationId>`: a hash with the highest applied
  `deletionSequence`, `deleted` once the final deletion applies (the tombstone), the attempts and
  lease token of a pending erasure, and `erased` once the erasure completes. It expires 90 days after its last change, which outlives every socket
  registration and marker (30 days) and the stream and dead-letter retention.
- `realtime:organization-deletion-pending`: a sorted set of the deleted organizations whose
  erasure is not complete, scored by the time of their next attempt.
- `realtime:organization-deletion-recovery`: the cursor, next scan time and next full rescan time
  of the deleted-organization export.

## API

`GET /internal/v1/deleted-organizations` of organization-service, signed as the system actor
`realtime-gateway` (the `INTERNAL_TOKEN_ISSUER` of the gateway) without an organization, pages of 100.

## Events consumed

`organization.deletion-scheduled.v1`, `organization.deletion-cancelled.v1` and
`organization.deleted.v1`, read with the organization-service validators of the installed
contracts: `asyncapi/realtime-gateway.yaml` does not list these channels yet. The durables are
`realtime-gateway__record-organization-deletion-scheduled`,
`realtime-gateway__record-organization-deletion-cancelled` and
`realtime-gateway__record-organization-deleted`. They read the retained history, use the default
redelivery schedule and do not gate admission: the sockets of the organization leave at the
scheduling through `session.organization-changed.v1` and the membership revalidation.

## Invariants

- A scheduling or a cancellation only records its `deletionSequence`, and only when it is greater
  than the applied one; an older one changes nothing. Nothing is restored at a cancellation.
- `organization.deleted.v1` applies whatever the applied sequence, writes the tombstone and drops
  every later deletion fact of the organization, a repeated final deletion included.
- From the tombstone on, the connection registry refuses any new socket registration of the
  organization and the presence store refuses any presence write of it, so a late disconnect,
  expiry or socket never recreates its presence. Each of these writers checks the tombstone inside
  its own Redis script, and the tombstone is written by a script too: Redis runs scripts one at a
  time, which gives the per-organization exclusion an advisory lock gives elsewhere.
- Each pass of the erasure fences every older registration of the tenant through its lease epoch,
  closes the sockets of `org:<organizationId>` on every replica, deletes the presence keys
  (`realtime:presence:<organizationId>:*`, the snapshot index and status budget, and its entries
  of the expiry index) and the connection markers, scopes, notice progress and visibility epoch.
  The lease epoch and the deletion's own fact marker stay until every older registration has
  expired. The erasure never scans the keyspace: the presence script lists each member's lease and
  state keys in `realtime:presence:member-keys:<organizationId>`, and the connection scripts list
  membership markers, scopes and notice progress in
  `realtime:connection:organization-keys:<organizationId>`. Keys written by a release before these
  indexes are not listed and expire on their own: presence within a day, markers within 30 days.
- Each erasure attempt leases the organization to a fresh token and counts the attempt; the
  lease, also the backoff of a failed attempt, doubles from two minutes up to one hour, so
  erasures never overlap and a failing one never blocks the others. Only the holder of the lease
  records the erasure as complete, after a pass that found nothing.

## Transactions

The gateway owns no database. The transition and the tombstone are one Redis script. The erasure
is idempotent and resumable: a failure leaves the organization in the pending set and the
`organization.deleted.v1` delivery fails for redelivery. A worker resumes due erasures every five
seconds, from the pending set, before and independently of the export read.

A recovery scan pages the deleted-organization export from its stored cursor, records each
tombstone as a final deletion and erases it, and on the last page keeps the cursor that produced
it and scans again ten minutes later. Once a day it restarts from the first page, since a
tombstone can sort behind the saved cursor, and a saved cursor the export rejects
(`400 request.invalid`) restarts it at once. It starts after the durables subscribed.

## Rollout

Run every replica on this release before enabling `REALTIME_ORGANIZATION_DELETION_ENABLED`: an
older replica neither checks the tombstone at registration or presence writes nor consumes the
deletion facts. Never roll back below this release while a deletion is pending (scheduled and not
cancelled) or an erasure is unfinished (`realtime:organization-deletion-pending` not empty).

## Decisions

Later relay facts of a deleted organization reach no socket: registration is refused and every
older registration is fenced. The fences such a late fact may still write expire within the
marker window.
