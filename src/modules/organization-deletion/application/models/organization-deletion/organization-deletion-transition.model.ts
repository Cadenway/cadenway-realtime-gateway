/**
 * One deletion transition of an organization. `sequence` is the event's `deletionSequence`, or
 * null for a final deletion discovered through the deleted-organization export, which carries none.
 */
export interface OrganizationDeletionTransition {
  // #region Properties
  /** Scheduling, cancellation or final deletion. */
  readonly kind: 'scheduled' | 'cancelled' | 'deleted';

  /** Position among the deletion transitions of the organization. */
  readonly sequence: number | null;
  // #endregion
}
