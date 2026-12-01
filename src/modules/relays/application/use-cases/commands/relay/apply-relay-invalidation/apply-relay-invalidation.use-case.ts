import type { RelayInvalidation } from '../../../../models/relay/relay-invalidation.model.js';
import type { RelayInvalidationPort } from '../../../../ports/outbound/connection/relay/relay-invalidation.port.js';

/** Applies revocation and visibility changes through the Connection capability. */
export class ApplyRelayInvalidation {
  // #region Constructor
  /** Binds the versioned connection invalidation operations. */
  public constructor(private readonly connections: RelayInvalidationPort) {}
  // #endregion

  // #region Methods
  /** Fences first and propagates failures so the broker may redeliver. */
  public async execute(input: RelayInvalidation, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    switch (input.kind) {
      case 'session-revoked':
        await this.connections.revokeSession(input.sessionId, input.version);
        break;
      case 'session-switched':
        await this.connections.switchSession(input.sessionId, input.version);
        break;
      case 'member-removed':
        await this.connections.removeMember(input.organizationId, input.memberId, input.version);
        break;
      case 'member-role':
        await this.connections.changeMemberRole(
          input.organizationId,
          input.memberId,
          input.version,
          input.role,
        );
        break;
      case 'member-roles':
        await this.changeMemberRoles(input, signal);
        break;
      case 'task-room':
        await this.connections.invalidateTaskRoom(
          input.organizationId,
          input.taskKey,
          input.action,
          signal,
        );
        break;
      case 'visibility':
        await this.connections.invalidateScope(
          input.organizationId,
          input.resource,
          input.resourceId,
          input.factId,
        );
        break;
    }
    signal.throwIfAborted();
  }

  /**
   * Records every role fence before closing any socket, so a slow or failed cleanup never leaves a
   * later membership with its former authority. Each cleanup is then attempted; the first failure
   * is rethrown for redelivery, which finds the fences already applied.
   */
  private async changeMemberRoles(
    input: Extract<RelayInvalidation, { kind: 'member-roles' }>,
    signal: AbortSignal,
  ): Promise<void> {
    for (const { memberId, version, role } of input.memberships) {
      signal.throwIfAborted();
      await this.connections.fenceMemberRole(input.organizationId, memberId, version, role);
    }
    let failure: { readonly reason: unknown } | undefined;
    for (const { memberId } of input.memberships) {
      try {
        await this.connections.closeInvalidatedMember(input.organizationId, memberId);
      } catch (reason: unknown) {
        failure ??= { reason };
      }
    }
    if (failure !== undefined) throw failure.reason;
  }
  // #endregion
}
