import type { OrganizationDeletionTransition } from '../../../../models/organization-deletion/organization-deletion-transition.model.js';
import type { OrganizationDeletionStore } from '../../../../ports/outbound/redis/organization-deletion/organization-deletion-store.port.js';
import type { EraseDeletedOrganization } from '../erase-deleted-organization/erase-deleted-organization.use-case.js';

/**
 * Applies a deletion transition of an organization, per "Ordering of the deletion events" of
 * `asyncapi/organization-service.yaml` in `@cadenway/contracts` 0.56.0.
 *
 * A scheduling or a cancellation only records its `deletionSequence`: the sockets of the
 * organization already leave at the scheduling through `session.organization-changed.v1` and the
 * membership revalidation, and nothing is restored at a cancellation. A final deletion writes the
 * tombstone, then erases the organization when its erasure is due and not leased to another
 * attempt; otherwise the lease holder or the worker completes it.
 */
export class RecordOrganizationDeletion {
  // #region Constructor
  /** Binds the shared deletion state, the erasure and the source of unique lease tokens. */
  public constructor(
    private readonly store: Pick<OrganizationDeletionStore, 'apply' | 'claimErasure'>,
    private readonly erase: Pick<EraseDeletedOrganization, 'execute'>,
    private readonly newToken: () => string,
  ) {}
  // #endregion

  // #region Methods
  /** Returns whether the transition changed the deletion state. */
  public async execute(
    organizationId: string,
    transition: OrganizationDeletionTransition,
    signal?: AbortSignal,
  ): Promise<'applied' | 'ignored'> {
    if (
      (transition.sequence !== null &&
        (!Number.isSafeInteger(transition.sequence) || transition.sequence < 1)) ||
      (transition.kind !== 'deleted' && transition.sequence === null)
    ) {
      throw new RangeError('A deletion transition needs a positive deletion sequence.');
    }
    const organization = organizationId.toLowerCase();
    const outcome = await this.store.apply(organization, transition);
    if (outcome.erasurePending) {
      const token = this.newToken();
      if ((await this.store.claimErasure(token, organization)) !== null) {
        await this.erase.execute(organization, token, signal);
      }
    }
    return outcome.applied ? 'applied' : 'ignored';
  }
  // #endregion
}
