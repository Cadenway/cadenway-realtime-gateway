import type { AccountMembershipPage } from '../../../../models/relay/account-membership-page.model.js';

/** Organization's current list of an account's active memberships, read page by page. */
export interface AccountMembershipsPort {
  // #region Methods
  /** Reads one page; an unavailable or malformed answer throws so the fact is redelivered. */
  accountMemberships(
    userId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<AccountMembershipPage>;
  // #endregion
}
