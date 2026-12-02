import type { OrganizationDeletionStore } from '../../../../ports/outbound/redis/organization-deletion/organization-deletion-store.port.js';
import type { EraseDeletedOrganization } from '../erase-deleted-organization/erase-deleted-organization.use-case.js';

/**
 * Resumes the erasures that a failed delivery or a stopped replica left incomplete, from the
 * tombstones and independently of the export read. Each attempt leases the oldest due erasure, so
 * a failing organization waits for its backoff while the others proceed.
 */
export class ErasePendingOrganizations {
  // #region Constructor
  /** Binds the pending erasures, the erasure and the source of unique lease tokens. */
  public constructor(
    private readonly store: Pick<OrganizationDeletionStore, 'claimErasure'>,
    private readonly erase: Pick<EraseDeletedOrganization, 'execute'>,
    private readonly newToken: () => string,
  ) {}
  // #endregion

  // #region Methods
  /** Attempts at most one due erasure. */
  public async execute(signal?: AbortSignal): Promise<'idle' | 'erased' | 'pending'> {
    const token = this.newToken();
    const organizationId = await this.store.claimErasure(token);
    if (organizationId === null) return 'idle';
    return this.erase.execute(organizationId, token, signal);
  }
  // #endregion
}
