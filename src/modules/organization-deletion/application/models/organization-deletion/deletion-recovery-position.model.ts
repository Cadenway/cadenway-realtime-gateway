/** Claimed position of the scan of the deleted-organization export. */
export interface DeletionRecoveryPosition {
  // #region Properties
  /** Cursor of the next page to read, or null to read from the first tombstone. */
  readonly cursor: string | null;
  // #endregion
}
