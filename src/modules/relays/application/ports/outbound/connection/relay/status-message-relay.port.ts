import type { MemberStatusMessageNotice } from '../../../../models/relay/member-status-message-notice.model.js';
import type { PersonalNotice } from '../../../../models/relay/personal-notice.model.js';
import type { RelayRecipient } from '../../../../models/relay/relay-recipient.model.js';

/** Account-wide and organization-room lookup and fenced delivery for status message notices. */
export interface StatusMessageRelayPort {
  // #region Methods
  /** Reads the ready connections authenticated as the account, in every organization. */
  accountRecipientsEverywhere(userId: string): Promise<readonly RelayRecipient[]>;

  /** Streams the ready connections of one organization room in bounded batches. */
  organizationRecipients(
    organizationId: string,
    signal: AbortSignal,
  ): AsyncIterable<readonly RelayRecipient[]>;

  /** Captures the still-current session, membership and visibility fence of a socket. */
  fence(recipient: RelayRecipient): Promise<string | null>;

  /** Derives the organization notice ID required by the browser contract. */
  memberStatusMessageNoticeId(organizationId: string, factId: string): string;

  /** Delivers to the recipient's own member room only if its fence is unchanged. */
  deliverPersonal(
    recipient: RelayRecipient,
    fence: string,
    notice: PersonalNotice,
  ): Promise<boolean>;

  /** Delivers to the recipient's organization room only if its fence is unchanged. */
  deliverOrganization(
    recipient: RelayRecipient,
    fence: string,
    notice: MemberStatusMessageNotice,
  ): Promise<boolean>;
  // #endregion
}
