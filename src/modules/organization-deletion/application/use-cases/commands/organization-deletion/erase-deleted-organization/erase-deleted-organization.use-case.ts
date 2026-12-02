import type { OrganizationConnectionsPort } from '../../../../ports/outbound/connection/organization-deletion/organization-connections.port.js';
import type { OrganizationPresencePort } from '../../../../ports/outbound/presence/organization-deletion/organization-presence.port.js';
import type { OrganizationDeletionStore } from '../../../../ports/outbound/redis/organization-deletion/organization-deletion-store.port.js';

/** Bound on the passes of one attempt; a later attempt resumes after the lease. */
const maximumPasses = 3;

/**
 * Erases what the gateway holds of a deleted organization, for the holder of its erasure lease.
 *
 * The tombstone already refuses every new socket registration and presence write. Each pass fences
 * every older registration of the tenant and closes its organization room on every replica, then
 * removes its presence and its Redis markers and epochs. The erasure is recorded as complete only
 * by the holder of the lease, after a pass that found nothing. Each step is idempotent: a failure
 * leaves the organization pending, retried after the lease.
 */
export class EraseDeletedOrganization {
  // #region Constructor
  /** Binds the connection and presence capabilities and the tombstone store. */
  public constructor(
    private readonly connections: OrganizationConnectionsPort,
    private readonly presence: OrganizationPresencePort,
    private readonly store: Pick<OrganizationDeletionStore, 'completeErasure' | 'deferErasure'>,
  ) {}
  // #endregion

  // #region Methods
  /** Returns whether this lease holder recorded the erasure as complete. */
  public async execute(
    organizationId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<'erased' | 'pending'> {
    for (let pass = 0; pass < maximumPasses; pass += 1) {
      signal?.throwIfAborted();
      const closed = await this.connections.closeOrganization(organizationId);
      signal?.throwIfAborted();
      const purged = await this.presence.purgeOrganization(organizationId);
      if (closed + purged === 0) {
        return (await this.store.completeErasure(organizationId, token)) ? 'erased' : 'pending';
      }
    }
    await this.store.deferErasure(organizationId, token, new Date());
    return 'pending';
  }
  // #endregion
}
