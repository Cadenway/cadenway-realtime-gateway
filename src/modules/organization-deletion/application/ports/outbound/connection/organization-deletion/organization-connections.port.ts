/** Closes the connections of a deleted organization on every replica. */
export interface OrganizationConnectionsPort {
  // #region Methods
  /**
   * Fences every registration, closes the organization room and erases its markers. Returns how
   * many sockets closed and keys went.
   */
  closeOrganization(organizationId: string): Promise<number>;
  // #endregion
}
