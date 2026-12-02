/** Erases the presence of a deleted organization. */
export interface OrganizationPresencePort {
  // #region Methods
  /** Removes every presence key of the organization; idempotent. Returns the count removed. */
  purgeOrganization(organizationId: string): Promise<number>;
  // #endregion
}
