/** What a transition changed and whether the organization still has to be erased. */
export interface OrganizationDeletionOutcome {
  // #region Properties
  /** Whether the transition changed the stored deletion state. */
  readonly applied: boolean;

  /** Whether the organization is deleted and its erasure is not recorded as complete. */
  readonly erasurePending: boolean;
  // #endregion
}
