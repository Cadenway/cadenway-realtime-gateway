import { EventEmitter } from 'node:events';

import type { Server } from 'socket.io';
import { describe, expect, it, vi } from 'vitest';

import type { RealtimeSession } from '../../../../application/models/connection/realtime-session.model.js';
import type { RedisSocketRegistry } from '../../redis/connection/redis-socket-registry.adapter.js';
import { SocketIoRecipients } from './socket-io-recipients.adapter.js';

const organizationId = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const taskRoom = 'task:019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b30';
const otherRoom = 'task:019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b40';

function session(): RealtimeSession {
  return {
    organizationId,
    sessionId: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b31',
    userId: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b32',
    memberId: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b33',
    sessionVersion: 2,
    expiresAt: Date.now() + 30_000,
    role: 'member',
  };
}

function socket(id: string, rooms: readonly string[] = [taskRoom]) {
  // The Engine.IO connection: its transport is busy while it writes, and it drains afterwards.
  const conn = Object.assign(new EventEmitter(), {
    transport: Object.assign(new EventEmitter(), { writable: true }),
    close: vi.fn(),
  });
  return {
    id,
    connected: true,
    rooms: new Set(rooms),
    data: { realtimeReady: true, realtimeSession: session() },
    conn,
    emit: vi.fn(),
    disconnect: vi.fn(),
  };
}

function replica(
  local: readonly ReturnType<typeof socket>[],
  roomIndex = new Map<string, Set<string>>(),
  pagedDiscovery = true,
) {
  const remoteDirectory = vi.fn();
  const register = vi.fn();
  const requestPages = vi
    .fn<(event: string, room: string, cursor: string) => Promise<unknown>>()
    .mockResolvedValue([]);
  const server = {
    in: remoteDirectory,
    on: register,
    serverSideEmitWithAck: requestPages,
    sockets: {
      sockets: new Map(local.map((value) => [value.id, value])),
      adapter: { rooms: roomIndex },
    },
  } as unknown as Server;
  const registry = {
    readFence: vi.fn<RedisSocketRegistry['readFence']>().mockResolvedValue('4'),
    markNoticeDelivered: vi
      .fn<RedisSocketRegistry['markNoticeDelivered']>()
      .mockResolvedValue(undefined),
    hasSubscription: vi.fn<RedisSocketRegistry['hasSubscription']>().mockResolvedValue(true),
  };
  const available = vi.fn(() => true);
  return {
    receiver: new SocketIoRecipients(() => server, registry, available, pagedDiscovery),
    registry,
    available,
    remoteDirectory,
    requestPages,
    register,
  };
}

function handoff(
  socketId: string,
  deadline = Date.now() + 5_000,
  packet: unknown = { type: 'task.updated.v1' },
  room = taskRoom,
): string {
  return JSON.stringify({ deadline, delivery: { socketId, room, fence: '4', packet } });
}

/** Lets pending registry replies and queued handoffs settle. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('owning socket replica', () => {
  it('keeps legacy discovery while installing page support during the compatibility rollout', async () => {
    const room = `task-key:${organizationId}:CAD-42`;
    const selected = socket('legacy');
    const { receiver, remoteDirectory, requestPages, register } = replica([], new Map(), false);
    remoteDirectory.mockReturnValue({ fetchSockets: vi.fn().mockResolvedValue([selected]) });

    receiver.onModuleInit();
    const pages = [];
    for await (const page of receiver.scan(room, new AbortController().signal)) pages.push(page);

    expect(pages).toEqual([[{ socketId: selected.id, session: selected.data.realtimeSession }]]);
    expect(remoteDirectory).toHaveBeenCalledExactlyOnceWith(room);
    expect(requestPages).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledExactlyOnceWith(
      'cadenway:recipient-page:v1',
      expect.any(Function),
    );
  });

  it('streams a large room without skipping remote sockets beyond the safe cursor', async () => {
    const room = `task-key:${organizationId}:CAD-42`;
    const local = Array.from({ length: 34 }, (_, index) =>
      socket(`a${String(index).padStart(2, '0')}`),
    );
    const remote = { socketId: 'b00', session: session() };
    const { receiver, remoteDirectory, requestPages } = replica(
      local,
      new Map([[room, new Set(local.map(({ id }) => id))]]),
    );
    requestPages.mockResolvedValue([{ recipients: [remote], hasMore: false }]);
    const pages: string[][] = [];

    for await (const page of receiver.scan(room, new AbortController().signal)) {
      pages.push(page.map(({ socketId }) => socketId));
    }

    expect(pages).toEqual([local.slice(0, 32).map(({ id }) => id), ['b00', 'a32', 'a33']]);
    expect(requestPages.mock.calls.map(([, , cursor]) => cursor)).toEqual(['', 'a31']);
    expect(remoteDirectory).not.toHaveBeenCalled();
  });

  it('pages an organization room and refuses a personal room as a discovery index', async () => {
    const room = `org:${organizationId}`;
    const local = socket('a00', [room]);
    const { receiver, requestPages } = replica([local], new Map([[room, new Set([local.id])]]));
    const pages: string[][] = [];

    for await (const page of receiver.scan(room, new AbortController().signal)) {
      pages.push(page.map(({ socketId }) => socketId));
    }

    expect(pages).toEqual([['a00']]);
    expect(requestPages).toHaveBeenCalledExactlyOnceWith('cadenway:recipient-page:v1', room, '');
    await expect(
      receiver
        .scan(`member:${organizationId}`, new AbortController().signal)
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toThrow();
  });

  it('rejects an incomplete replica response and lets the broker retry', async () => {
    const { receiver, requestPages } = replica([]);
    requestPages.mockResolvedValue([{ recipients: [], hasMore: true }]);
    await expect(
      receiver
        .scan(`task-key:${organizationId}:CAD-42`, new AbortController().signal)
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toThrow('Incomplete realtime recipient page.');
  });

  it('abandons recipient discovery when the broker deadline expires before a replica replies', async () => {
    const { receiver, requestPages } = replica([]);
    requestPages.mockImplementation(() => new Promise(() => undefined));
    const delivery = new AbortController();
    const result = receiver
      .scan(`task-key:${organizationId}:CAD-42`, delivery.signal)
      [Symbol.asyncIterator]()
      .next();

    delivery.abort();

    await expect(result).rejects.toThrow('Realtime recipient discovery expired.');
  });

  it('sends a valid handoff only to the local socket on the owning replica', async () => {
    const target = socket('first-socket');
    const other = socket('second-socket');
    const first = replica([target]);
    const second = replica([other]);

    await Promise.all([
      first.receiver.receive(handoff(target.id)),
      second.receiver.receive(handoff(target.id)),
    ]);

    expect(first.registry.hasSubscription).toHaveBeenCalledExactlyOnceWith(
      target.id,
      target.data.realtimeSession,
      '4',
      taskRoom,
    );
    expect(second.registry.hasSubscription).not.toHaveBeenCalled();
    expect(target.emit).toHaveBeenCalledExactlyOnceWith('change', {
      type: 'task.updated.v1',
    });
    expect(other.emit).not.toHaveBeenCalled();
  });

  it('queues notices while the transport writes and emits them in order once it drains', async () => {
    const target = socket('socket');
    const { receiver } = replica([target]);

    await receiver.receive(handoff(target.id));
    target.conn.transport.writable = false;
    const queued = [
      receiver.receive(handoff(target.id, Date.now() + 5_000, { type: 'git.links-changed.v1' })),
      receiver.receive(handoff(target.id, Date.now() + 5_000, { type: 'comment.created.v1' })),
    ];
    await turn();
    expect(target.emit).toHaveBeenCalledOnce();

    // As in Engine.IO: `drain` while still not writable, then `ready` once writable.
    target.conn.transport.emit('drain');
    await turn();
    expect(target.emit).toHaveBeenCalledOnce();
    target.conn.transport.writable = true;
    target.conn.transport.emit('ready');
    await Promise.all(queued);

    expect(target.emit.mock.calls).toEqual([
      ['change', { type: 'task.updated.v1' }],
      ['change', { type: 'git.links-changed.v1' }],
      ['change', { type: 'comment.created.v1' }],
    ]);
    expect(target.conn.close).not.toHaveBeenCalled();
  });

  it('authorizes a queued notice again at the drain and drops it after an eviction or a fence move', async () => {
    const target = socket('socket', [taskRoom, otherRoom]);
    const { receiver, registry } = replica([target]);
    target.conn.transport.writable = false;
    const queued = [
      receiver.receive(handoff(target.id, Date.now() + 5_000, { type: 'evicted' }, otherRoom)),
      receiver.receive(handoff(target.id, Date.now() + 5_000, { type: 'fenced' })),
      receiver.receive(handoff(target.id, Date.now() + 5_000, { type: 'kept' })),
    ];
    await turn();

    target.rooms.delete(otherRoom);
    registry.hasSubscription.mockResolvedValueOnce(false);
    target.conn.transport.writable = true;
    target.conn.transport.emit('ready');
    await Promise.all(queued);

    expect(target.emit.mock.calls).toEqual([['change', { type: 'kept' }]]);
  });

  it('closes the transport of a socket more than 64 notices behind so its client reconnects', async () => {
    const target = socket('socket');
    const { receiver } = replica([target]);
    target.conn.transport.writable = false;
    const queued = Array.from({ length: 64 }, () => receiver.receive(handoff(target.id)));
    await turn();
    expect(target.conn.close).not.toHaveBeenCalled();

    await receiver.receive(handoff(target.id));
    await Promise.all(queued);

    expect(target.conn.close).toHaveBeenCalledExactlyOnceWith(true);
    expect(target.disconnect).not.toHaveBeenCalled();
    target.conn.transport.writable = true;
    target.conn.transport.emit('ready');
    await turn();
    expect(target.emit).not.toHaveBeenCalled();
  });

  it('settles queued notices as not emitted when the connection closes', async () => {
    const target = socket('socket');
    const { receiver, registry } = replica([target]);
    target.conn.transport.writable = false;
    const queued = receiver.receive(handoff(target.id));
    await turn();

    target.conn.emit('close');
    await queued;

    expect(target.emit).not.toHaveBeenCalled();
    expect(registry.markNoticeDelivered).not.toHaveBeenCalled();
  });

  it('drops a handoff revoked after publication and before the owning replica can emit', async () => {
    const target = socket('socket');
    const { receiver, registry } = replica([target]);
    registry.hasSubscription.mockResolvedValueOnce(false);

    await receiver.receive(handoff(target.id));

    expect(registry.hasSubscription).toHaveBeenCalledOnce();
    expect(target.emit).not.toHaveBeenCalled();
  });

  it('drops an expired handoff and one that completes after local availability is lost', async () => {
    const target = socket('socket');
    const { receiver, available, registry } = replica([target]);

    await receiver.receive(handoff(target.id, Date.now()));
    expect(registry.hasSubscription).not.toHaveBeenCalled();

    registry.hasSubscription.mockImplementationOnce(() => {
      available.mockReturnValue(false);
      return Promise.resolve(true);
    });
    await receiver.receive(handoff(target.id));
    expect(target.emit).not.toHaveBeenCalled();
  });

  it('records only emitted tracked handoffs and tolerates a recording failure', async () => {
    const target = socket('socket');
    const { receiver, registry } = replica([target]);
    const noticeId = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b35';
    const tracked = (deadline = Date.now() + 5_000) => {
      const value = JSON.parse(handoff(target.id, deadline)) as { delivery: { noticeId?: string } };
      value.delivery.noticeId = noticeId;
      return JSON.stringify(value);
    };
    await receiver.receive(tracked(Date.now()));
    registry.hasSubscription.mockResolvedValueOnce(false);
    await receiver.receive(tracked());
    target.rooms.clear();
    await receiver.receive(tracked());
    expect(registry.markNoticeDelivered).not.toHaveBeenCalled();
    target.rooms.add(taskRoom);
    registry.markNoticeDelivered.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(receiver.receive(tracked())).resolves.toBeUndefined();
    expect(target.emit).toHaveBeenCalledOnce();
    expect(registry.markNoticeDelivered).toHaveBeenCalledExactlyOnceWith(
      organizationId,
      noticeId,
      target.id,
    );
  });

  it('uses only the local organization index and rechecks scope before presence delivery', async () => {
    const room = `org:${organizationId}`;
    const target = socket('owned', [room]);
    const staleForeign = socket('foreign', [room]);
    staleForeign.data.realtimeSession = {
      ...staleForeign.data.realtimeSession,
      organizationId: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b34',
    };
    const { receiver, remoteDirectory, registry } = replica(
      [target, staleForeign],
      new Map([[room, new Set([target.id, staleForeign.id, 'not-local'])]]),
    );
    const packet = { type: 'user.status-changed.v1' };
    await receiver.deliverPresence(organizationId, packet, () => true);

    expect(remoteDirectory).not.toHaveBeenCalled();
    expect(registry.readFence).toHaveBeenCalledExactlyOnceWith(
      target.id,
      target.data.realtimeSession,
    );
    expect(target.emit).toHaveBeenCalledExactlyOnceWith('change', packet);
    expect(staleForeign.emit).not.toHaveBeenCalled();
  });

  it('does not emit an old online status after a newer invisible member becomes offline', async () => {
    const room = `org:${organizationId}`;
    const target = socket('owned', [room]);
    const { receiver, registry } = replica([target], new Map([[room, new Set([target.id])]]));
    let completeAuthorization!: (allowed: boolean) => void;
    const delayedAuthorization = new Promise<boolean>((resolve) => {
      completeAuthorization = resolve;
    });
    registry.hasSubscription.mockReturnValueOnce(delayedAuthorization);
    let current = true;
    const online = { type: 'user.status-changed.v1', data: { status: 'online' } };
    const invisible = { type: 'user.status-changed.v1', data: { status: 'offline' } };

    const oldDelivery = receiver.deliverPresence(organizationId, online, () => current);
    await vi.waitFor(() => {
      expect(registry.hasSubscription).toHaveBeenCalledOnce();
    });
    current = false;
    await receiver.deliverPresence(organizationId, invisible, () => true);
    completeAuthorization(true);
    await oldDelivery;

    expect(target.emit).toHaveBeenCalledExactlyOnceWith('change', invisible);
  });
});
