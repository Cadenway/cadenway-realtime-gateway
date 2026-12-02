import { randomUUID } from 'node:crypto';

import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConnectionRecipients } from '../../../../../connection/application/use-cases/commands/connection/connection-recipients/connection-recipients.use-case.js';
import type { ConnectionRecipient } from '../../../../../connection/application/models/connection/connection-recipient.model.js';
import { RedisSocketRegistry } from '../../../../../connection/infrastructure/adapters/redis/connection/redis-socket-registry.adapter.js';
import { ManagePresence } from '../../../../../presence/application/use-cases/commands/presence/manage-presence/manage-presence.use-case.js';
import type { PresenceConnection } from '../../../../../presence/application/models/presence/presence.model.js';
import { RedisPresenceStore } from '../../../../../presence/infrastructure/adapters/redis/presence/redis-presence-store.adapter.js';
import { EraseDeletedOrganization } from '../../../../application/use-cases/commands/organization-deletion/erase-deleted-organization/erase-deleted-organization.use-case.js';
import { RecordOrganizationDeletion } from '../../../../application/use-cases/commands/organization-deletion/record-organization-deletion/record-organization-deletion.use-case.js';
import { RedisOrganizationDeletionStore } from './redis-organization-deletion-store.adapter.js';

const image =
  'redis:8.10.3-alpine@sha256:7958cfbb9d152f87dadfbc89f1b0b15938f0b81ff8982feb327476f4911935c3';

/** Atelier Nord, deleted by its owner Camille Martin. */
const atelierNordId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';

/** Another organization, which must keep all of its state. */
const otherOrganizationId = '01938f6e-0000-7000-8000-000000000002';

const pendingKey = 'realtime:organization-deletion-pending';

function connection(organizationId: string): PresenceConnection {
  return {
    organizationId,
    memberId: randomUUID(),
    socketId: randomUUID(),
    sessionId: randomUUID(),
    sessionVersion: 1,
    expiresAt: Date.now() + 60_000,
    userId: randomUUID(),
    role: 'member',
  };
}

describe('Redis organization deletion', () => {
  let container: StartedRedisContainer;
  let redis: Redis;
  let store: RedisOrganizationDeletionStore;
  let registry: RedisSocketRegistry;
  let presence: RedisPresenceStore;

  async function keys(pattern: string): Promise<string[]> {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, page] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      found.push(...page);
      cursor = next;
    } while (cursor !== '0');
    return found.sort();
  }

  beforeAll(async () => {
    container = await new RedisContainer(image).start();
    redis = new Redis(container.getConnectionUrl());
    store = new RedisOrganizationDeletionStore(redis);
    registry = new RedisSocketRegistry(redis);
    presence = new RedisPresenceStore(redis);
  });

  afterAll(async () => {
    await redis.quit();
    await container.stop();
  });

  it('applies the deletion facts by sequence, and the final deletion over any later one', async () => {
    const organizationId = randomUUID();
    const apply = (kind: 'scheduled' | 'cancelled' | 'deleted', sequence: number | null) =>
      store.apply(organizationId, { kind, sequence });
    const ignored = { applied: false, erasurePending: false };

    // The cancellation of deletion 1 overtakes its scheduling.
    await expect(apply('cancelled', 2)).resolves.toEqual({ applied: true, erasurePending: false });
    await expect(apply('scheduled', 1)).resolves.toEqual(ignored);
    await expect(apply('scheduled', 3)).resolves.toEqual({ applied: true, erasurePending: false });
    await expect(apply('cancelled', 2)).resolves.toEqual(ignored);
    await expect(apply('cancelled', 5)).resolves.toEqual({ applied: true, erasurePending: false });
    // The final deletion wins even when a later transition was applied first.
    await expect(apply('deleted', 4)).resolves.toEqual({ applied: true, erasurePending: true });
    await expect(
      redis.hgetall(`realtime:organization-deletion:${organizationId}`),
    ).resolves.toEqual({ sequence: '5', deleted: '1' });
    await expect(
      redis.pttl(`realtime:organization-deletion:${organizationId}`),
    ).resolves.toBeGreaterThan(80 * 24 * 60 * 60 * 1_000);
    await expect(redis.zscore(pendingKey, organizationId)).resolves.not.toBeNull();
    await expect(apply('deleted', null)).resolves.toEqual({ applied: false, erasurePending: true });

    const token = randomUUID();
    await expect(store.claimErasure(token, organizationId)).resolves.toBe(organizationId);
    await expect(store.completeErasure(organizationId, token)).resolves.toBe(true);
    await expect(redis.zscore(pendingKey, organizationId)).resolves.toBeNull();
    await expect(apply('deleted', 4)).resolves.toEqual(ignored);
    await expect(apply('scheduled', 9)).resolves.toEqual(ignored);
    await expect(
      redis.hget(`realtime:organization-deletion:${organizationId}`, 'sequence'),
    ).resolves.toBe('5');
  });

  it('erases presence, connections and markers of the deleted organization only, idempotently', async () => {
    const deleted = connection(atelierNordId);
    const other = connection(otherOrganizationId);
    for (const socket of [deleted, other]) {
      expect(await registry.register(socket.socketId, socket)).toBe(true);
      expect(await presence.connect(socket)).toBe(true);
      // A removed colleague's marker; the socket's own membership stays current.
      await registry.markMembershipRemoved(socket.organizationId, randomUUID(), 2);
      await registry.invalidateScope(socket.organizationId, 'list', randomUUID(), randomUUID());
    }
    // A closed socket leaves its rooms, as Socket.IO does once the transport closes.
    let open = [deleted, other];
    const recipients = (room: string): readonly ConnectionRecipient[] =>
      open
        .filter((socket) => room === `org:${socket.organizationId}`)
        .map(({ socketId, ...session }) => ({ socketId, session }));
    const transport = {
      read: vi.fn((room: string) => Promise.resolve(recipients(room))),
      scan: vi.fn(),
      leave: vi.fn(),
      disconnect: vi.fn((recipient: ConnectionRecipient) => {
        open = open.filter((socket) => socket.socketId !== recipient.socketId);
      }),
    };
    const unused = () => Promise.reject(new Error('Task is not consulted by the deletion.'));
    const erase = new EraseDeletedOrganization(
      new ConnectionRecipients(registry, transport, {
        list: unused,
        task: unused,
        subject: unused,
      }),
      new ManagePresence(presence),
      store,
    );
    const record = new RecordOrganizationDeletion(store, erase, randomUUID);

    // The writers index the organization's keys, so the erasure never scans the keyspace.
    const connectionIndex = `realtime:connection:organization-keys:${atelierNordId}`;
    const presenceIndex = `realtime:presence:member-keys:${atelierNordId}`;
    await expect(redis.smembers(connectionIndex)).resolves.toHaveLength(3);
    await expect(redis.smembers(presenceIndex)).resolves.toEqual(
      expect.arrayContaining([
        `realtime:presence:${atelierNordId}:${deleted.memberId}:sockets`,
        `realtime:presence:${atelierNordId}:${deleted.memberId}:state`,
      ]),
    );
    await expect(record.execute(atelierNordId, { kind: 'deleted', sequence: 3 })).resolves.toBe(
      'applied',
    );
    await expect(redis.exists(connectionIndex, presenceIndex)).resolves.toBe(0);

    const { socketId: deletedSocketId, ...deletedSession } = deleted;
    expect(transport.disconnect).toHaveBeenCalledExactlyOnceWith({
      socketId: deletedSocketId,
      session: deletedSession,
    });
    await expect(keys(`realtime:presence:${atelierNordId}:*`)).resolves.toEqual([]);
    await expect(keys(`realtime:presence:*:${atelierNordId}`)).resolves.toEqual([]);
    // Only the deletion's own fact marker stays, until it expires, so a later pass changes nothing.
    await expect(keys(`realtime:connection:*:${atelierNordId}:*`)).resolves.toEqual([
      `realtime:connection:organization-fact:${atelierNordId}:organization-deleted`,
    ]);
    await expect(keys(`realtime:connection:visibility:${atelierNordId}`)).resolves.toEqual([]);
    await expect(redis.zrange('realtime:presence:due', '0', '-1')).resolves.toEqual([
      `${otherOrganizationId}/${other.memberId}`,
    ]);
    await expect(
      redis.pttl(`realtime:connection:organization-lease:${atelierNordId}`),
    ).resolves.toBeGreaterThan(0);
    await expect(redis.zscore(pendingKey, atelierNordId)).resolves.toBeNull();
    await expect(
      redis.hget(`realtime:organization-deletion:${atelierNordId}`, 'erased'),
    ).resolves.toBe('1');

    // The other organization keeps its presence, markers and epochs.
    await expect(keys(`realtime:presence:${otherOrganizationId}:*`)).resolves.toHaveLength(2);
    await expect(keys(`realtime:connection:member:${otherOrganizationId}:*`)).resolves.toHaveLength(
      1,
    );
    await expect(registry.readFence(other.socketId, other)).resolves.toMatch(/^\d+$/u);

    // The older registration is fenced, a new one is refused and a late disconnect writes nothing.
    await expect(registry.readFence(deleted.socketId, deleted)).resolves.toBeNull();
    const late = connection(atelierNordId);
    await expect(registry.register(late.socketId, late)).resolves.toBe(false);
    await presence.disconnect(deleted);
    await expect(presence.connect(late)).resolves.toBe(false);
    await expect(keys(`realtime:presence:${atelierNordId}:*`)).resolves.toEqual([]);
    await expect(presence.expire(500)).resolves.toBe(0);

    // A redelivered final deletion finds the erasure complete and changes nothing.
    transport.disconnect.mockClear();
    await expect(record.execute(atelierNordId, { kind: 'deleted', sequence: 3 })).resolves.toBe(
      'ignored',
    );
    expect(transport.disconnect).not.toHaveBeenCalled();
  });

  it('leases each erasure to one attempt, with a backoff that never blocks the others', async () => {
    await redis.del(pendingKey);
    const [first, second] = [randomUUID(), randomUUID()].sort();
    if (first === undefined || second === undefined) throw new Error('Expected two organizations.');
    await store.apply(first, { kind: 'deleted', sequence: 2 });
    await store.apply(second, { kind: 'deleted', sequence: 2 });
    const crashed = randomUUID();
    await expect(store.claimErasure(crashed, first)).resolves.toBe(first);
    // A second attempt on the same organization waits for the lease.
    await expect(store.claimErasure(randomUUID(), first)).resolves.toBeNull();
    const score = Number(await redis.zscore(pendingKey, first));
    expect(score).toBeGreaterThan(Date.now() + 60_000);
    await expect(redis.hget(`realtime:organization-deletion:${first}`, 'attempts')).resolves.toBe(
      '1',
    );
    // The crashed attempt keeps its lease; the next attempt takes the other organization.
    const next = randomUUID();
    await expect(store.claimErasure(next)).resolves.toBe(second);
    // Only the holder of the lease may record the erasure.
    await expect(store.completeErasure(first, next)).resolves.toBe(false);
    await expect(store.completeErasure(second, next)).resolves.toBe(true);
    // The next attempt after the backoff doubles the lease.
    await redis.zadd(pendingKey, Date.now() - 1, first);
    await expect(store.claimErasure(randomUUID())).resolves.toBe(first);
    expect(Number(await redis.zscore(pendingKey, first))).toBeGreaterThan(Date.now() + 200_000);
  });

  it('leases the recovery scan, rescans daily from the first page and keeps a moved position', async () => {
    const lease = (): Date => new Date(Date.now() + 120_000);
    const tomorrow = (): Date => new Date(Date.now() + 86_400_000);
    await expect(store.claimRecoveryScan(lease(), tomorrow())).resolves.toEqual({ cursor: null });
    await expect(store.claimRecoveryScan(lease(), tomorrow())).resolves.toBeNull();
    await store.saveRecoveryScan(null, 'after-studio-pivot', null);
    await expect(store.claimRecoveryScan(lease(), tomorrow())).resolves.toEqual({
      cursor: 'after-studio-pivot',
    });
    // A slower replica that read the first page cannot move the scan back.
    await store.saveRecoveryScan(null, 'stale', null);
    await store.saveRecoveryScan('after-studio-pivot', 'after-studio-pivot', null);
    await expect(store.claimRecoveryScan(lease(), tomorrow())).resolves.toEqual({
      cursor: 'after-studio-pivot',
    });
    // The daily full rescan starts again from the first page.
    await store.saveRecoveryScan('after-studio-pivot', 'after-studio-pivot', null);
    await redis.hset('realtime:organization-deletion-recovery', 'nextFullScanAt', '0');
    await expect(store.claimRecoveryScan(lease(), tomorrow())).resolves.toEqual({ cursor: null });
    expect(
      Number(await redis.hget('realtime:organization-deletion-recovery', 'nextFullScanAt')),
    ).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  });
});
