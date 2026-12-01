/** One page of an account's active memberships, as Organization lists them. */
export interface AccountMembershipPage {
  // #region Properties
  /** The account's membership in each listed organization. */
  readonly items: readonly { readonly organizationId: string; readonly memberId: string }[];

  /** Opaque cursor of the next page, or null on the last page. */
  readonly nextCursor: string | null;
  // #endregion
}
