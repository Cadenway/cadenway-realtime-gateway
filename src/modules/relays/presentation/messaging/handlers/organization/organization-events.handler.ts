import {
  ORGANIZATION_OWNERSHIP_TRANSFERRED_V1,
  eventSchemas,
} from '@cadenway/contracts/events/organization-service';
import type { OrganizationOwnershipTransferredV1 } from '@cadenway/contracts/events/organization-service';
import type { EventConsumers } from '@cadenway/nest-messaging';
import type { OnApplicationBootstrap } from '@nestjs/common';

import type { ApplyRelayInvalidation } from '../../../../application/use-cases/commands/relay/apply-relay-invalidation/apply-relay-invalidation.use-case.js';
import { invalidationRedelivery } from '../relay/relay-events.handler.js';

/**
 * Durables of the Organization facts that invalidate existing authorization, granted separately by
 * the broker. Once enabled they gate admission with the other invalidation durables.
 */
export const organizationInvalidationHandlers = {
  ownershipTransferred: 'relay-organization-ownership-transferred',
} as const;

type TransferredMembership =
  | OrganizationOwnershipTransferredV1['newOwner']
  | OrganizationOwnershipTransferredV1['previousOwner'];

/**
 * Subscribes to the Organization facts that change the role of memberships outside
 * `member.role-changed.v1`. The payload is read with the installed organization-service validator,
 * the same message the realtime contract references for its member events.
 */
export class OrganizationEventsHandler implements OnApplicationBootstrap {
  // #region Constructor
  /** Binds JetStream deliveries to membership role fences; disabled until the broker grants them. */
  public constructor(
    private readonly consumers: EventConsumers,
    private readonly invalidation: ApplyRelayInvalidation,
    private readonly enabled = false,
  ) {}
  // #endregion

  // #region Methods
  /**
   * Applies each of the two membership changes of a transfer exactly as a `member.role-changed.v1`
   * of its `membershipVersion`: the Redis marker keeps the greatest version, so a redelivery or a
   * version already passed by a later role change or removal changes nothing, and only sockets that
   * no longer match the current role are closed. A failed fence leaves the fact for redelivery; the
   * membership already applied is then a no-op.
   */
  public async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    await this.consumers.subscribe({
      handler: organizationInvalidationHandlers.ownershipTransferred,
      redelivery: invalidationRedelivery,
      schemas: eventSchemas,
      event: ORGANIZATION_OWNERSHIP_TRANSFERRED_V1,
      handle: async (fact, { signal }) => {
        const organizationId = fact.organizationId.toLowerCase();
        for (const membership of [fact.newOwner, fact.previousOwner]) {
          signal.throwIfAborted();
          await this.applyRole(organizationId, membership, signal);
        }
        signal.throwIfAborted();
      },
    });
  }

  private applyRole(
    organizationId: string,
    membership: TransferredMembership,
    signal: AbortSignal,
  ): Promise<void> {
    return this.invalidation.execute(
      {
        kind: 'member-role',
        organizationId,
        memberId: membership.memberId.toLowerCase(),
        version: membership.membershipVersion,
        role: membership.role,
      },
      signal,
    );
  }
  // #endregion
}
