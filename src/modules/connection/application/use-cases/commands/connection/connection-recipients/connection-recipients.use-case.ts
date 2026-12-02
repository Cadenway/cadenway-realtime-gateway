import type { ConnectionRecipient } from '../../../../models/connection/connection-recipient.model.js';
import type { ConnectionRoomProof } from '../../../../models/connection/connection-room-proof.model.js';
import type { NotificationSubject } from '../../../../models/connection/notification-subject.model.js';
import type { RealtimeRoom } from '../../../../models/connection/realtime-room.model.js';
import type { RealtimeSession } from '../../../../models/connection/realtime-session.model.js';
import type { RoomSelection } from '../../../../models/connection/room-selection.model.js';
import type { RecipientRegistry } from '../../../../ports/outbound/redis/connection/recipient-registry.port.js';
import type { RecipientTransport } from '../../../../ports/outbound/socket-io/connection/recipient-transport.port.js';
import type { RoomAccessPort } from '../../../../ports/outbound/task/visibility/room-access.port.js';

/** Controls recipient discovery, current access, delivery and invalidation for relays. */
export class ConnectionRecipients {
  // #region Constructor
  /** Binds the shared lease registry, cluster transport and authoritative Task access. */
  public constructor(
    private readonly registry: RecipientRegistry,
    private readonly transport: RecipientTransport,
    private readonly access: RoomAccessPort,
  ) {}
  // #endregion

  // #region Methods
  /** Reads a room's recipients, enforcing the producer's trusted organization. */
  public async execute(
    organizationId: string,
    room: RealtimeRoom,
  ): Promise<readonly ConnectionRecipient[]> {
    return this.readWithin(organizationId, room);
  }

  /** Resolves a producer's Task key through the private authorized connection index. */
  public async readTask(
    organizationId: string,
    taskKey: string,
  ): Promise<readonly ConnectionRecipient[]> {
    return this.readWithin(organizationId, `task-key:${organizationId}:${taskKey}`);
  }

  /**
   * Reads the ready connections authenticated as one account in the producer's organization,
   * through the private account index joined at handshake. Sockets of another account are dropped.
   * Sockets admitted by a replica of the previous build joined only the organization-scoped
   * `account:<organizationId>:<userId>` name, so both names are read and merged by socket until
   * every replica runs a build that joins `account:<userId>` and those sockets have closed.
   */
  public async readAccount(
    organizationId: string,
    userId: string,
  ): Promise<readonly ConnectionRecipient[]> {
    const indexes = await Promise.all([
      this.readWithin(organizationId, `account:${userId}`),
      this.readWithin(organizationId, `account:${organizationId}:${userId}`),
    ]);
    const recipients = new Map<string, ConnectionRecipient>();
    for (const recipient of indexes.flat()) {
      if (recipient.session.userId === userId && !recipients.has(recipient.socketId)) {
        recipients.set(recipient.socketId, recipient);
      }
    }
    return [...recipients.values()];
  }

  /**
   * Reads the ready connections authenticated as one account in every organization, through the
   * same private account index without its organization filter. The account is the one the
   * redeemed ticket established at handshake; sockets of another account are dropped. The
   * previous build's organization-scoped names cannot be enumerated without an organization, so
   * sockets admitted by such a replica are not found here during a rolling deployment.
   */
  public async readAccountEverywhere(userId: string): Promise<readonly ConnectionRecipient[]> {
    const recipients = await this.transport.read(`account:${userId}`);
    return recipients.filter(({ session }) => session.userId === userId);
  }

  /** Asks Task, as the recipient's account and organization, for a subject's current visibility. */
  public subjectVisible(
    recipient: ConnectionRecipient,
    subject: NotificationSubject,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    return this.access.subject(recipient.session, subject, signal);
  }

  /** Streams the organization room's ready connections in bounded batches across replicas. */
  public scanOrganization(
    organizationId: string,
    signal: AbortSignal,
  ): AsyncIterable<readonly ConnectionRecipient[]> {
    return this.scanWithin(organizationId, `org:${organizationId}`, signal);
  }

  /** Finds candidate recipients subscribed to a list in the organization. */
  public scanList(
    organizationId: string,
    listId: string,
    signal: AbortSignal,
  ): AsyncIterable<readonly ConnectionRecipient[]> {
    return this.scanWithin(organizationId, `list:${listId}`, signal);
  }

  /** Streams ready task subscribers in bounded batches across gateway replicas. */
  public scanTask(
    organizationId: string,
    taskKey: string,
    signal: AbortSignal,
  ): AsyncIterable<readonly ConnectionRecipient[]> {
    return this.scanWithin(organizationId, `task-key:${organizationId}:${taskKey}`, signal);
  }

  /** Captures the current lease and visibility generation before consulting the resource owner. */
  public fence(recipient: ConnectionRecipient): Promise<string | null> {
    return this.registry.readFence(recipient.socketId, recipient.session);
  }

  /** Resolves the selected resource as the actor bound at handshake. */
  public async authorized(
    recipient: ConnectionRecipient,
    selection: RoomSelection,
    signal?: AbortSignal,
  ): Promise<ConnectionRoomProof | null> {
    signal?.throwIfAborted();
    if (selection.kind === 'organization') return null;
    const { session } = recipient;
    if (selection.kind === 'list') {
      const proof = await this.access.list(session, selection.listId, signal);
      return proof?.organizationId === session.organizationId && proof.listId === selection.listId
        ? proof
        : null;
    }
    const proof = await this.access.task(session, selection.taskKey, signal);
    return proof?.organizationId === session.organizationId &&
      proof.taskKey === selection.taskKey &&
      proof.taskId !== undefined
      ? proof
      : null;
  }

  /** Checks shared delivery progress before repeating an authorization decision. */
  public noticeDelivered(recipient: ConnectionRecipient, noticeId: string): Promise<boolean> {
    return this.registry.noticeDelivered(
      recipient.session.organizationId,
      noticeId,
      recipient.socketId,
    );
  }

  /** Hands off a single change only when Redis still validates its exact recipient fence. */
  public deliver(
    recipient: ConnectionRecipient,
    room: RealtimeRoom,
    fence: string,
    packet: unknown,
    noticeId?: string,
  ): Promise<boolean> {
    return this.registry.publish(
      recipient.socketId,
      recipient.session,
      fence,
      room,
      packet,
      noticeId,
    );
  }

  /** Removes an obsolete subscription without resolving a hidden task or list. */
  public async evict(
    recipient: ConnectionRecipient,
    selection: RoomSelection,
    fence: string,
  ): Promise<boolean> {
    const room = await this.registry.evict(recipient.socketId, recipient.session, fence, selection);
    if (room === null) return false;
    const rooms =
      selection.kind === 'task'
        ? [room, `task-key:${recipient.session.organizationId}:${selection.taskKey}`]
        : [room];
    this.transport.leave(recipient, rooms);
    return true;
  }

  /** Fences the session permanently, then closes sockets still registered for it. */
  public async revokeSession(sessionId: string, version: number): Promise<void> {
    await this.registry.markSessionRevoked(sessionId, version);
    await this.closeInvalidated(
      `session:${sessionId}`,
      (session) => session.sessionId === sessionId,
    );
  }

  /** Fences earlier context versions, preserving sockets opened in a current context. */
  public async switchSession(sessionId: string, version: number): Promise<void> {
    await this.registry.markOrganizationChanged(sessionId, version);
    await this.closeInvalidated(
      `session:${sessionId}`,
      (session) => session.sessionId === sessionId,
    );
  }

  /** Invalidates and closes the membership only inside the producer's organization. */
  public async removeMember(
    organizationId: string,
    memberId: string,
    version: number,
  ): Promise<void> {
    await this.registry.markMembershipRemoved(organizationId, memberId, version);
    await this.closeMember(organizationId, memberId);
  }

  /** Fences outdated membership assertions and closes only the invalidated connections. */
  public async changeMemberRole(
    organizationId: string,
    memberId: string,
    version: number,
    role: RealtimeSession['role'],
  ): Promise<void> {
    await this.fenceMemberRole(organizationId, memberId, version, role);
    await this.closeInvalidatedMember(organizationId, memberId);
  }

  /**
   * Records a membership role at its version without closing sockets. From then on every
   * registration, room join and delivery of an older registration or another role is refused;
   * a lower or equal version changes nothing.
   */
  public fenceMemberRole(
    organizationId: string,
    memberId: string,
    version: number,
    role: RealtimeSession['role'],
  ): Promise<void> {
    return this.registry.markMembershipRole(organizationId, memberId, version, role);
  }

  /**
   * Closes the membership's sockets in the organization whose registration no longer passes the
   * recorded fences. Idempotent: a current socket is kept.
   */
  public closeInvalidatedMember(organizationId: string, memberId: string): Promise<void> {
    return this.closeMember(organizationId, memberId);
  }

  /** Refuses deliveries still carrying the previous visibility epoch. */
  public advanceVisibility(organizationId: string): Promise<void> {
    return this.registry.advanceVisibility(organizationId);
  }

  /** Fences old proofs before removing only affected subscriptions across replicas. */
  public async invalidateTaskRoom(
    organizationId: string,
    taskKey: string,
    action: 'trash' | 'purge',
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await this.advanceVisibility(organizationId);
    signal.throwIfAborted();
    const recipients = await this.readTask(organizationId, taskKey);
    const selection = { kind: 'task', taskKey } as const;
    const concurrency = 8;
    for (let offset = 0; offset < recipients.length; offset += concurrency) {
      signal.throwIfAborted();
      const outcomes = await Promise.allSettled(
        recipients
          .slice(offset, offset + concurrency)
          .map((recipient) => this.reconcileTaskSelection(recipient, selection, action, signal)),
      );
      const failed = outcomes.find((outcome) => outcome.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
    signal.throwIfAborted();
  }

  /** Persists a broad invalidation checked by the watchdog of every existing tenant socket. */
  public disconnectOrganization(organizationId: string, factId: string): Promise<void> {
    return this.registry.invalidateOrganizationLeases(organizationId, factId);
  }

  /**
   * Closes a deleted organization for good: fences every registration of the tenant, closes the
   * sockets of its organization room on every replica, then erases its Redis markers and epochs.
   * Idempotent; a failure leaves the work for a retry. New registrations are already refused by
   * the organization's tombstone, which the caller records first. Returns how many sockets closed
   * and keys went, so that a pass that found nothing can be recognized.
   */
  public async closeOrganization(organizationId: string): Promise<number> {
    await this.registry.invalidateOrganizationLeases(organizationId, 'organization-deleted');
    const closed = await this.closeInvalidated(
      `org:${organizationId}`,
      (session) => session.organizationId === organizationId,
    );
    return closed + (await this.registry.purgeOrganization(organizationId));
  }

  /** Applies one resource fence before any further delivery can use older authorization. */
  public invalidateScope(
    organizationId: string,
    kind: 'space' | 'list' | 'task',
    scopeId: string,
    factId: string,
  ): Promise<void> {
    return this.registry.invalidateScope(organizationId, kind, scopeId, factId);
  }

  private async reconcileTaskSelection(
    recipient: ConnectionRecipient,
    selection: Extract<RoomSelection, { kind: 'task' }>,
    action: 'trash' | 'purge',
    signal: AbortSignal,
  ): Promise<void> {
    const fence = await this.fence(recipient);
    signal.throwIfAborted();
    if (fence === null) return;
    if (action === 'trash' && (await this.authorized(recipient, selection, signal)) !== null) {
      return;
    }
    signal.throwIfAborted();
    if (await this.evict(recipient, selection, fence)) return;
    const currentFence = await this.fence(recipient);
    if (currentFence !== null && currentFence !== fence) {
      throw new Error('Task room invalidation overlapped with a visibility change.');
    }
  }

  private async readWithin(
    organizationId: string,
    index: string,
  ): Promise<readonly ConnectionRecipient[]> {
    const recipients = await this.transport.read(index);
    return recipients.filter(({ session }) => session.organizationId === organizationId);
  }

  private async *scanWithin(
    organizationId: string,
    index: string,
    signal: AbortSignal,
  ): AsyncIterable<readonly ConnectionRecipient[]> {
    for await (const page of this.transport.scan(index, signal)) {
      yield page.filter(({ session }) => session.organizationId === organizationId);
    }
  }

  private async closeMember(organizationId: string, memberId: string): Promise<void> {
    await this.closeInvalidated(
      `member:${memberId}`,
      (session) => session.organizationId === organizationId && session.memberId === memberId,
    );
  }

  private async closeInvalidated(
    room: string,
    matches: (session: RealtimeSession) => boolean,
  ): Promise<number> {
    const candidates = await this.transport.read(room, true);
    let closed = 0;
    for (const recipient of candidates) {
      if (!matches(recipient.session) || (await this.fence(recipient)) !== null) continue;
      this.transport.disconnect(recipient);
      closed += 1;
    }
    return closed;
  }
  // #endregion
}
