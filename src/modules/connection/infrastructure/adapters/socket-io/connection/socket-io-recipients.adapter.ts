import { addAbortListener } from 'node:events';

import type { Server, Socket } from 'socket.io';
import { z } from 'zod';

import { samlSourceMembershipSchema } from '../../../../../../infrastructure/http/saml-source-membership.schema.js';
import type { ConnectionRecipient } from '../../../../application/models/connection/connection-recipient.model.js';
import type { RealtimeRoom } from '../../../../application/models/connection/realtime-room.model.js';
import type { RealtimeSession } from '../../../../application/models/connection/realtime-session.model.js';
import type { RecipientTransport } from '../../../../application/ports/outbound/socket-io/connection/recipient-transport.port.js';
import type { RedisSocketRegistry } from '../../redis/connection/redis-socket-registry.adapter.js';

const sessionSchema = z.strictObject({
  sessionId: z.uuid(),
  sessionVersion: z.int().positive(),
  expiresAt: z.int().positive(),
  organizationId: z.uuid(),
  memberId: z.uuid(),
  userId: z.uuid(),
  role: z.enum(['owner', 'admin', 'member', 'guest']),
  samlSourceMembership: samlSourceMembershipSchema.optional(),
});

const projectionSchema = z.object({
  realtimeReady: z.boolean().optional(),
  realtimeSession: sessionSchema,
});

const recipientPageEvent = 'cadenway:recipient-page:v1';
const recipientPageSize = 32;
const recipientPageTimeoutMs = 5_000;
const recipientPageSchema = z.strictObject({
  recipients: z
    .array(z.strictObject({ socketId: z.string().min(1).max(128), session: sessionSchema }))
    .max(recipientPageSize),
  hasMore: z.boolean(),
});
type RecipientPage = z.output<typeof recipientPageSchema>;

const deliveryIndexSchema = z
  .string()
  .regex(/^((org|list):[0-9a-f-]{36}|task-key:[0-9a-f-]{36}:[a-z0-9-]{1,100})$/iu);
const recipientCursorSchema = z.string().max(128);

const socketRoom = z.custom<RealtimeRoom>(
  (value) => typeof value === 'string' && /^(org|member|list|task):[0-9a-f-]{36}$/u.test(value),
);

const handoffSchema = z.strictObject({
  deadline: z.int().positive(),
  delivery: z.strictObject({
    socketId: z.string().min(1).max(128),
    room: socketRoom,
    fence: z.string().regex(/^[0-9]{1,20}$/u),
    packet: z.record(z.string(), z.unknown()),
    noticeId: z.uuid().optional(),
  }),
});

// The wire envelope adds only its computed deadline and nesting above the publisher's lease bound.
const maximumHandoffWireBytes = 8_256;
const presenceDeliveryMs = 5_000;
// Notices a socket may queue while its transport is still writing; beyond, it must resynchronize.
const maximumQueuedPackets = 32;

/** A notice authorized for one local socket, with what a later recheck needs. */
interface LocalNotice {
  // #region Properties
  /** The session, room and fence it was authorized with, and its handoff deadline. */
  readonly session: RealtimeSession;
  readonly room: RealtimeRoom;
  readonly fence: string;
  readonly deadline: number;
  readonly packet: unknown;
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly onEmitted?: (() => void) | undefined;
  // #endregion
}

/** A queued notice and the timer that resynchronizes the socket if it is still queued at expiry. */
interface QueuedNotice extends LocalNotice {
  // #region Properties
  /** Fires at the notice's deadline. */
  readonly expiry: ReturnType<typeof setTimeout>;
  // #endregion
}

/** Outcome of assessing a notice again: emit it, drop it silently, or resynchronize the socket. */
type NoticeVerdict = 'authorized' | 'revoked' | 'stale';

/** The ordered notices one socket waits for, and the listeners that release them. */
interface SocketBacklog {
  // #region Properties
  /** Queued notices in arrival order. */
  readonly notices: QueuedNotice[];
  flushing: boolean;
  disarm: (() => void) | undefined;
  readonly release: () => void;
  // #endregion
}

function isInLocalRoom(socket: Socket, room: RealtimeRoom): boolean {
  return socket.connected && socket.rooms.has(room);
}

// Read afresh at each step: a write or an await can change it.
function isWritable(socket: Socket): boolean {
  return socket.conn.transport.writable;
}

function emitNotice(socket: Socket, notice: LocalNotice): void {
  socket.emit('change', notice.packet);
  notice.onEmitted?.();
}

/** Uses server-owned Socket.IO indexes and the Redis adapter for cross-instance control. */
export class SocketIoRecipients implements RecipientTransport {
  // #region Properties
  /** Returns a bounded local projection only to other servers sharing the Socket.IO adapter. */
  private readonly respondToPage = (
    index: unknown,
    cursor: unknown,
    respond: (page: RecipientPage | null) => void,
  ): void => {
    if (typeof respond !== 'function') return;
    const room = deliveryIndexSchema.safeParse(index);
    const after = recipientCursorSchema.safeParse(cursor);
    respond(room.success && after.success ? this.localPage(room.data, after.data) : null);
  };

  /** Notices each local socket waits to receive, in order, while its transport is busy. */
  private readonly backlogs = new WeakMap<Socket, SocketBacklog>();
  // #endregion

  // #region Constructor
  /** Resolves the active Socket.IO server after Nest initializes the gateway. */
  public constructor(
    private readonly server: () => Server | undefined,
    private readonly registry: Pick<
      RedisSocketRegistry,
      'readFence' | 'hasSubscription' | 'markNoticeDelivered'
    >,
    private readonly available: () => boolean,
    private readonly pagedDiscovery: boolean,
  ) {}
  // #endregion

  // #region Methods
  /** Registers a private adapter-level RPC. Browser sockets cannot invoke server events. */
  public onModuleInit(): void {
    this.readyServer().on(recipientPageEvent, this.respondToPage);
  }

  /** Detaches the private handler when the replica stops. */
  public onApplicationShutdown(): void {
    this.server()?.off(recipientPageEvent, this.respondToPage);
  }

  /** Returns verified sockets, including pending admission only to fence them. */
  public async read(room: string, includePending = false): Promise<readonly ConnectionRecipient[]> {
    const sockets = await this.readyServer().in(room).fetchSockets();
    return sockets.flatMap((socket) => {
      const verified = projectionSchema.safeParse(socket.data);
      if (!verified.success || (!includePending && verified.data.realtimeReady !== true)) return [];
      return [{ socketId: socket.id, session: verified.data.realtimeSession }];
    });
  }

  /** Advances a shared cursor only past recipients covered by every replica's reply. */
  public async *scan(
    room: string,
    signal: AbortSignal,
  ): AsyncIterable<readonly ConnectionRecipient[]> {
    const index = deliveryIndexSchema.parse(room);
    if (!this.pagedDiscovery) {
      signal.throwIfAborted();
      const recipients = await this.read(index);
      signal.throwIfAborted();
      yield recipients;
      return;
    }
    let cursor = '';
    for (;;) {
      signal.throwIfAborted();
      const returned = await this.requestPages(index, cursor, signal);
      signal.throwIfAborted();
      const pages = z.array(recipientPageSchema).parse(returned);
      pages.push(this.localPage(index, cursor));

      let next: string | undefined;
      for (const { recipients, hasMore } of pages) {
        let last = cursor;
        for (const recipient of recipients) {
          if (recipient.socketId <= last) throw new Error('Invalid realtime recipient page.');
          last = recipient.socketId;
        }
        if (hasMore && recipients.length !== recipientPageSize)
          throw new Error('Incomplete realtime recipient page.');
        if (hasMore && (next === undefined || last < next)) next = last;
      }

      const nextCursor = next;
      yield pages.flatMap(({ recipients }) =>
        nextCursor === undefined
          ? recipients
          : recipients.filter(({ socketId }) => socketId <= nextCursor),
      );
      if (nextCursor === undefined) return;
      cursor = nextCursor;
    }
  }

  /** Handles the replica's internal handoff and emits only to a still-authorized local socket. */
  public async receive(serialized: string): Promise<void> {
    if (!this.available() || Buffer.byteLength(serialized) > maximumHandoffWireBytes) return;
    let decoded: unknown;
    try {
      decoded = JSON.parse(serialized) as unknown;
    } catch {
      return;
    }
    const parsed = handoffSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.deadline <= Date.now()) return;
    const { deadline, delivery } = parsed.data;
    const socket = this.readyServer().sockets.sockets.get(delivery.socketId);
    if (socket === undefined) return;
    const session = this.readySession(socket);
    if (session === null) return;
    const { noticeId } = delivery;
    // Records a tracked socket only once the notice is really emitted, which may happen after this
    // handoff returned: a queued notice must not hold the inbox's shared capacity.
    const recordEmission =
      noticeId === undefined
        ? undefined
        : (): void => {
            void this.registry
              .markNoticeDelivered(session.organizationId, noticeId, socket.id)
              .catch(() => undefined);
          };
    await this.emitLocal(
      socket,
      session,
      delivery.room,
      delivery.fence,
      deadline,
      delivery.packet,
      undefined,
      recordEmission,
    );
  }

  /** Rechecks local socket authorization and presence freshness before emitting. */
  public async deliverPresence(
    organizationId: string,
    packet: unknown,
    stillCurrent: () => boolean,
  ): Promise<void> {
    if (!this.available() || !stillCurrent()) return;
    const namespace = this.readyServer().sockets;
    const room = `org:${organizationId}` as const;
    const members = namespace.adapter.rooms.get(room);
    if (members === undefined) return;
    const deadline = Date.now() + presenceDeliveryMs;
    for (const id of members) {
      if (!this.available() || !stillCurrent() || Date.now() >= deadline) return;
      const socket = namespace.sockets.get(id);
      if (socket === undefined) continue;
      const session = this.readySession(socket);
      if (session?.organizationId !== organizationId) continue;
      const fence = await this.registry.readFence(id, session);
      if (fence !== null)
        await this.emitLocal(socket, session, room, fence, deadline, packet, stillCurrent);
    }
  }

  /** Leaves only the selected indexes for one socket. */
  public leave(recipient: ConnectionRecipient, rooms: readonly string[]): void {
    this.readyServer()
      .in(recipient.socketId)
      .socketsLeave([...rooms]);
  }

  /** Closes a single socket across gateway instances. */
  public disconnect(recipient: ConnectionRecipient): void {
    this.readyServer().in(recipient.socketId).disconnectSockets(true);
  }

  private localPage(index: string, cursor: string): RecipientPage {
    const namespace = this.readyServer().sockets;
    const members = namespace.adapter.rooms.get(index);
    const recipients: ConnectionRecipient[] = [];
    // Engine.IO admission bounds the local index, independent of the cluster's total audience.
    for (const socketId of [...(members ?? [])].sort()) {
      if (socketId <= cursor) continue;
      const socket = namespace.sockets.get(socketId);
      if (!socket?.connected) continue;
      const session = this.readySession(socket);
      if (session === null) continue;
      if (recipients.length === recipientPageSize) return { recipients, hasMore: true };
      recipients.push({ socketId, session });
    }
    return { recipients, hasMore: false };
  }

  private requestPages(index: string, cursor: string, signal: AbortSignal): Promise<unknown> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(recipientPageTimeoutMs)]);
    const request: Promise<unknown> = this.readyServer().serverSideEmitWithAck(
      recipientPageEvent,
      index,
      cursor,
    );
    return new Promise((resolve, reject) => {
      const listener = addAbortListener(deadline, () => {
        reject(new Error('Realtime recipient discovery expired.'));
      });
      void request.then(resolve, reject).finally(() => {
        listener[Symbol.dispose]();
      });
    });
  }

  /**
   * Checks the owner state after Redis returns, then emits or queues the notice. Resolves whether
   * the notice was accepted (emitted or queued), never waiting for a queued emission: callers that
   * share capacity, such as the inbox and presence fan-out, stay free. `onEmitted` runs only when
   * the notice really leaves.
   */
  private async emitLocal(
    socket: Socket,
    session: RealtimeSession,
    room: RealtimeRoom,
    fence: string,
    deadline: number,
    packet: unknown,
    stillCurrent?: () => boolean,
    onEmitted?: () => void,
  ): Promise<boolean> {
    const notice: LocalNotice = { session, room, fence, deadline, packet, stillCurrent, onEmitted };
    if ((await this.assess(socket, notice)) !== 'authorized') return false;
    return this.send(socket, notice);
  }

  /**
   * Repeats the owner checks. `revoked`: the socket left the room, its fence moved or a newer
   * presence superseded the notice; the client must not receive it. `stale`: the deadline passed,
   * the replica is unavailable or the fence could not be read; the client may miss a change.
   */
  private async assess(socket: Socket, notice: LocalNotice): Promise<NoticeVerdict> {
    const { session, room, fence, deadline, stillCurrent } = notice;
    if (stillCurrent?.() === false || !isInLocalRoom(socket, room)) return 'revoked';
    let allowed: boolean;
    try {
      allowed = await this.registry.hasSubscription(socket.id, session, fence, room);
    } catch {
      return 'stale';
    }
    if (!allowed || stillCurrent?.() === false || !isInLocalRoom(socket, room)) return 'revoked';
    if (!this.available() || Date.now() >= Math.min(deadline, session.expiresAt)) return 'stale';
    return 'authorized';
  }

  /**
   * Emits at once while the transport is writable and nothing waits; otherwise queues the notice
   * under the gateway's control. A volatile emit would discard it while the transport still writes
   * the previous packet, and a plain emit would leave it in Engine.IO's buffer past a later
   * revocation. A socket that would queue more than `maximumQueuedPackets` is resynchronized.
   */
  private send(socket: Socket, notice: LocalNotice): boolean {
    const existing = this.backlogs.get(socket);
    if (existing === undefined && isWritable(socket)) {
      emitNotice(socket, notice);
      return true;
    }
    const backlog = existing ?? this.openBacklog(socket);
    if (backlog.notices.length >= maximumQueuedPackets) {
      this.resynchronize(socket, backlog);
      return false;
    }
    const expiry = setTimeout(
      () => {
        this.resynchronize(socket, backlog);
      },
      Math.max(0, Math.min(notice.deadline, notice.session.expiresAt) - Date.now()),
    );
    expiry.unref();
    backlog.notices.push({ ...notice, expiry });
    this.arm(socket, backlog);
    return true;
  }

  /** Starts a backlog that is discarded when the connection closes. */
  private openBacklog(socket: Socket): SocketBacklog {
    const onClose = (): void => {
      const current = this.backlogs.get(socket);
      if (current !== undefined) this.closeBacklog(socket, current);
    };
    socket.conn.once('close', onClose);
    const backlog: SocketBacklog = {
      notices: [],
      flushing: false,
      disarm: undefined,
      release: () => socket.conn.off('close', onClose),
    };
    this.backlogs.set(socket, backlog);
    return backlog;
  }

  /** Waits for the transport to finish its write, or for a new transport after an upgrade. */
  private arm(socket: Socket, backlog: SocketBacklog): void {
    if (backlog.flushing || backlog.disarm !== undefined) return;
    if (isWritable(socket)) {
      void this.flush(socket, backlog);
      return;
    }
    const transport = socket.conn.transport;
    const wake = (): void => {
      backlog.disarm?.();
      void this.flush(socket, backlog);
    };
    // Engine.IO transports emit `ready` once writable again; `drain` comes before that flag is set.
    transport.on('ready', wake);
    socket.conn.on('upgrade', wake);
    backlog.disarm = () => {
      transport.off('ready', wake);
      socket.conn.off('upgrade', wake);
      backlog.disarm = undefined;
    };
  }

  /**
   * Emits queued notices in order, one per transport write, after assessing each again. A revoked
   * notice is dropped silently; a stale one resynchronizes the socket.
   */
  private async flush(socket: Socket, backlog: SocketBacklog): Promise<void> {
    if (backlog.flushing) return;
    backlog.flushing = true;
    let waiting = false;
    try {
      while (this.backlogs.get(socket) === backlog && backlog.notices.length > 0) {
        const head = backlog.notices[0];
        if (head === undefined || !isWritable(socket)) {
          waiting = true;
          break;
        }
        const verdict = await this.assess(socket, head);
        if (backlog.notices[0] !== head) continue;
        if (verdict === 'stale') {
          this.resynchronize(socket, backlog);
          break;
        }
        if (verdict === 'authorized' && !isWritable(socket)) {
          waiting = true;
          break;
        }
        backlog.notices.shift();
        clearTimeout(head.expiry);
        if (verdict === 'authorized') emitNotice(socket, head);
      }
    } finally {
      backlog.flushing = false;
    }
    if (this.backlogs.get(socket) !== backlog) return;
    if (waiting) this.arm(socket, backlog);
    else if (backlog.notices.length === 0) this.closeBacklog(socket, backlog);
  }

  /**
   * Closes the transport of a socket that could miss a change it is entitled to (too far behind,
   * expired or unverifiable queued notice): the client sees a transport close, reconnects with a
   * fresh ticket and refetches. A Socket.IO server disconnect would stop its reconnection.
   */
  private resynchronize(socket: Socket, backlog: SocketBacklog): void {
    if (this.backlogs.get(socket) !== backlog) return;
    this.closeBacklog(socket, backlog);
    socket.conn.close(true);
  }

  /** Forgets the backlog and the notices it still holds. */
  private closeBacklog(socket: Socket, backlog: SocketBacklog): void {
    if (this.backlogs.get(socket) === backlog) this.backlogs.delete(socket);
    backlog.disarm?.();
    backlog.release();
    for (const notice of backlog.notices.splice(0)) clearTimeout(notice.expiry);
  }

  private readySession(socket: Socket): RealtimeSession | null {
    const checked = projectionSchema.safeParse(socket.data);
    return checked.success && checked.data.realtimeReady === true
      ? checked.data.realtimeSession
      : null;
  }

  private readyServer(): Server {
    const server = this.server();
    if (server === undefined) throw new Error('Realtime transport is unavailable.');
    return server;
  }
  // #endregion
}
