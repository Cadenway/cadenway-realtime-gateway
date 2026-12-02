import type { Redis } from 'ioredis';

import { organizationDeletionKey } from '../../../../../../infrastructure/redis/realtime-socket-authority.js';
import type { DeletionRecoveryPosition } from '../../../../application/models/organization-deletion/deletion-recovery-position.model.js';
import type { OrganizationDeletionOutcome } from '../../../../application/models/organization-deletion/organization-deletion-outcome.model.js';
import type { OrganizationDeletionTransition } from '../../../../application/models/organization-deletion/organization-deletion-transition.model.js';
import type { OrganizationDeletionStore } from '../../../../application/ports/outbound/redis/organization-deletion/organization-deletion-store.port.js';

/**
 * Deleted organizations whose erasure is not recorded as complete, scored by the time in epoch
 * milliseconds of their next attempt.
 */
const pendingKey = 'realtime:organization-deletion-pending';

/** Cursor, next scan time and next full rescan time of the deleted-organization export. */
const recoveryKey = 'realtime:organization-deletion-recovery';

/**
 * Retention of a deletion state. It outlives every socket registration and marker (30 days), the
 * event stream and its dead-letter replay window, so no late fact or socket of the organization
 * finds it gone. A pending erasure keeps its tombstone: each attempt renews it.
 */
const retentionMs = 90 * 24 * 60 * 60 * 1_000;

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const nowLua = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

// Redis serializes the order of the deletion transitions of one organization across replicas.
// Reply: { applied, erasurePending }.
const applyScript = `
${nowLua}
local state = redis.call('HMGET', KEYS[1], 'sequence', 'deleted', 'erased')
local applied = tonumber(state[1] or '0')
local kind, sequence, retention = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
if state[2] == '1' then
  if state[3] == '1' then return { 0, 0 } end
  return { 0, 1 }
end
if kind == 'deleted' then
  if sequence and sequence > applied then applied = sequence end
  redis.call('HSET', KEYS[1], 'sequence', applied, 'deleted', '1')
  redis.call('PEXPIRE', KEYS[1], retention)
  redis.call('ZADD', KEYS[2], 'NX', now, ARGV[4])
  return { 1, 1 }
end
if not sequence or sequence <= applied then return { 0, 0 } end
redis.call('HSET', KEYS[1], 'sequence', sequence)
redis.call('PEXPIRE', KEYS[1], retention)
return { 1, 0 }
`;

// Leases one due erasure. KEYS[1] pending set; ARGV: token, organization ('' for the oldest due),
// key prefix of the deletion states, retention.
const claimScript = `
${nowLua}
local organization = ARGV[2]
if organization == '' then
  local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 1)
  if #due == 0 then return false end
  organization = due[1]
else
  local score = redis.call('ZSCORE', KEYS[1], organization)
  if not score or tonumber(score) > now then return false end
end
local state = ARGV[3] .. organization
if redis.call('HGET', state, 'deleted') ~= '1' then
  redis.call('ZREM', KEYS[1], organization)
  return false
end
local attempts = redis.call('HINCRBY', state, 'attempts', 1)
local lease = math.min(120000 * math.pow(2, math.min(attempts - 1, 5)), 3600000)
redis.call('HSET', state, 'erasureToken', ARGV[1])
redis.call('PEXPIRE', state, tonumber(ARGV[4]))
redis.call('ZADD', KEYS[1], now + lease, organization)
return organization
`;

const deferScript = `
if redis.call('HGET', KEYS[1], 'erasureToken') ~= ARGV[1] then return 0 end
redis.call('ZADD', KEYS[2], 'XX', tonumber(ARGV[2]), ARGV[3])
return 1
`;

const completeScript = `
if redis.call('HGET', KEYS[1], 'erasureToken') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'erased', '1')
redis.call('HDEL', KEYS[1], 'erasureToken', 'attempts')
redis.call('ZREM', KEYS[2], ARGV[2])
return 1
`;

const claimScanScript = `
${nowLua}
if tonumber(redis.call('HGET', KEYS[1], 'nextScanAt') or '0') > now then return false end
redis.call('HSET', KEYS[1], 'nextScanAt', ARGV[1])
if tonumber(redis.call('HGET', KEYS[1], 'nextFullScanAt') or '0') <= now then
  redis.call('HSET', KEYS[1], 'cursor', '', 'nextFullScanAt', ARGV[2])
end
return { redis.call('HGET', KEYS[1], 'cursor') or '' }
`;

const saveScanScript = `
if (redis.call('HGET', KEYS[1], 'cursor') or '') ~= ARGV[1] then return 0 end
local next = ARGV[3]
if next == '' then
  ${nowLua}
  next = now
end
redis.call('HSET', KEYS[1], 'cursor', ARGV[2], 'nextScanAt', next)
return 1
`;

function tenant(organizationId: string): string {
  const organization = organizationId.toLowerCase();
  if (!identifier.test(organization)) throw new Error('Invalid organization deletion scope');
  return organization;
}

/** Redis-backed deletion state; Redis is the only store of the gateway. */
export class RedisOrganizationDeletionStore implements OrganizationDeletionStore {
  // #region Constructor
  /** Uses the shared connection with its offline queue disabled. */
  public constructor(private readonly redis: Redis) {}
  // #endregion

  // #region Methods
  /** Applies one transition atomically and reports whether an erasure is due. */
  public async apply(
    organizationId: string,
    transition: OrganizationDeletionTransition,
  ): Promise<OrganizationDeletionOutcome> {
    const organization = tenant(organizationId);
    const reply = await this.redis.eval(
      applyScript,
      2,
      organizationDeletionKey(organization),
      pendingKey,
      transition.kind,
      transition.sequence === null ? '' : String(transition.sequence),
      String(retentionMs),
      organization,
    );
    if (!Array.isArray(reply) || reply.length !== 2)
      throw new Error('Unexpected Redis organization deletion reply');
    return { applied: reply[0] === 1, erasurePending: reply[1] === 1 };
  }

  /** Leases the given or the oldest due erasure. */
  public async claimErasure(token: string, organizationId?: string): Promise<string | null> {
    const organization = organizationId === undefined ? '' : tenant(organizationId);
    const reply = await this.redis.eval(
      claimScript,
      1,
      pendingKey,
      token,
      organization,
      organizationDeletionKey(''),
      String(retentionMs),
    );
    if (reply === null) return null;
    if (typeof reply !== 'string' || !identifier.test(reply))
      throw new Error('Unexpected Redis organization deletion reply');
    return reply;
  }

  /** Moves the next attempt while the lease is still this token's. */
  public async deferErasure(organizationId: string, token: string, retryAt: Date): Promise<void> {
    const organization = tenant(organizationId);
    await this.redis.eval(
      deferScript,
      2,
      organizationDeletionKey(organization),
      pendingKey,
      token,
      String(retryAt.getTime()),
      organization,
    );
  }

  /** Marks the tombstone erased and leaves the pending set, for the lease holder only. */
  public async completeErasure(organizationId: string, token: string): Promise<boolean> {
    const organization = tenant(organizationId);
    const reply = await this.redis.eval(
      completeScript,
      2,
      organizationDeletionKey(organization),
      pendingKey,
      token,
      organization,
    );
    return reply === 1;
  }

  /** Leases the scan when it is due, from the first page when the full rescan is due. */
  public async claimRecoveryScan(
    leaseUntil: Date,
    nextFullScanAt: Date,
  ): Promise<DeletionRecoveryPosition | null> {
    const reply = await this.redis.eval(
      claimScanScript,
      1,
      recoveryKey,
      String(leaseUntil.getTime()),
      String(nextFullScanAt.getTime()),
    );
    if (reply === null) return null;
    if (!Array.isArray(reply) || typeof reply[0] !== 'string')
      throw new Error('Unexpected Redis organization deletion reply');
    return { cursor: reply[0] === '' ? null : reply[0] };
  }

  /** Advances the scan from the cursor that was read. */
  public async saveRecoveryScan(
    expectedCursor: string | null,
    cursor: string | null,
    nextScanAt: Date | null,
  ): Promise<void> {
    await this.redis.eval(
      saveScanScript,
      1,
      recoveryKey,
      expectedCursor ?? '',
      cursor ?? '',
      nextScanAt === null ? '' : String(nextScanAt.getTime()),
    );
  }
  // #endregion
}
