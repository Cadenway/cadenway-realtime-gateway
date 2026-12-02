import type { DeletionRecoveryPosition } from '../../../../models/organization-deletion/deletion-recovery-position.model.js';
import type { OrganizationDeletionOutcome } from '../../../../models/organization-deletion/organization-deletion-outcome.model.js';
import type { OrganizationDeletionTransition } from '../../../../models/organization-deletion/organization-deletion-transition.model.js';

/** Deletion state, tombstones and recovery position shared by every gateway replica. */
export interface OrganizationDeletionStore {
  // #region Methods
  /**
   * Atomically applies a transition: a scheduling or a cancellation only when its sequence is
   * greater than the applied one, a final deletion whatever the sequence; once the organization is
   * deleted every later transition changes nothing.
   */
  apply(
    organizationId: string,
    transition: OrganizationDeletionTransition,
  ): Promise<OrganizationDeletionOutcome>;

  /**
   * Leases the erasure of an organization to `token` and counts the attempt, when its erasure is
   * due: the organization given, or else the deleted organization whose next attempt is the
   * oldest. The lease, also the backoff of a failed attempt, doubles from two minutes up to one
   * hour, so erasures never overlap and a failing one never blocks the others. Returns the leased
   * organization, or null.
   */
  claimErasure(token: string, organizationId?: string): Promise<string | null>;

  /** Moves the next attempt of an erasure that `token` still holds. */
  deferErasure(organizationId: string, token: string, retryAt: Date): Promise<void>;

  /** Records the erasure as complete only for the holder of the lease; false otherwise. */
  completeErasure(organizationId: string, token: string): Promise<boolean>;

  /**
   * Leases the recovery scan until `leaseUntil` when it is due, or returns null. When the daily
   * full rescan is due, the position restarts from the first page and the next full rescan is set
   * to `nextFullScanAt`.
   */
  claimRecoveryScan(
    leaseUntil: Date,
    nextFullScanAt: Date,
  ): Promise<DeletionRecoveryPosition | null>;

  /**
   * Moves the recovery scan from `expectedCursor` to `cursor`. A null `nextScanAt` continues at
   * once. A position another replica moved meanwhile is kept.
   */
  saveRecoveryScan(
    expectedCursor: string | null,
    cursor: string | null,
    nextScanAt: Date | null,
  ): Promise<void>;
  // #endregion
}
