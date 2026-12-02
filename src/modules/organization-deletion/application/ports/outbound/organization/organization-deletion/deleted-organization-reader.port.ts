/** Reads the tombstones of the organizations deleted for good from organization-service. */
export interface DeletedOrganizationReader {
  // #region Methods
  /**
   * Lists one page of deleted organization identifiers in deletion order, or `cursor-rejected`
   * when the export answers `400 request.invalid` to the given cursor.
   */
  deletedOrganizations(
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<
    { readonly items: readonly string[]; readonly nextCursor: string | null } | 'cursor-rejected'
  >;
  // #endregion
}
