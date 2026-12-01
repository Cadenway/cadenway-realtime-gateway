import type { MemberStatusMessageNotice } from '../../../../models/relay/member-status-message-notice.model.js';
import type { PersonalNotice } from '../../../../models/relay/personal-notice.model.js';
import type { RelayRecipient } from '../../../../models/relay/relay-recipient.model.js';
import type { StatusMessageFact } from '../../../../models/relay/status-message-fact.model.js';
import type { StatusMessageRelayPort } from '../../../../ports/outbound/connection/relay/status-message-relay.port.js';
import type { AccountMembershipsPort } from '../../../../ports/outbound/organization/membership/account-memberships.port.js';

const concurrency = 8;
const maximumAttempts = 3;

/**
 * Relays a change of an account's status message, a fact outside any organization. The account's
 * own ready connections, in every organization, receive `user.status-message-changed.v1` through
 * their member rooms. Then, for each organization where Organization lists an active membership,
 * the owner, admin and member connections of that organization receive
 * `member.status-message-changed.v1` naming only that membership. Every delivery requires the
 * fence captured beforehand to stay current; an unavailable lookup or fence check throws so the
 * broker redelivers the fact, and receivers tolerate a repeated notice by its version.
 */
export class RelayStatusMessage {
  // #region Constructor
  /** Binds the account index, organization rooms, fenced transport and Organization's list. */
  public constructor(
    private readonly connections: StatusMessageRelayPort,
    private readonly memberships: AccountMembershipsPort,
  ) {}
  // #endregion

  // #region Methods
  /** Delivers the personal notices, then the organization notices page by page. */
  public async execute(fact: StatusMessageFact, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const own = (await this.connections.accountRecipientsEverywhere(fact.userId)).filter(
      ({ session }) => session.userId === fact.userId,
    );
    signal.throwIfAborted();
    const personal: PersonalNotice = {
      id: fact.id,
      type: 'user.status-message-changed.v1',
      at: fact.occurredAt,
      version: fact.version,
      data: {},
    };
    await this.deliverAll(own, signal, (recipient, fence) =>
      this.connections.deliverPersonal(recipient, fence, personal),
    );

    let cursor: string | null = null;
    const seen = new Set<string>();
    for (;;) {
      signal.throwIfAborted();
      const page = await this.memberships.accountMemberships(fact.userId, cursor, signal);
      for (const { organizationId, memberId } of page.items) {
        await this.relayToOrganization(fact, organizationId, memberId, signal);
      }
      if (page.nextCursor === null) return;
      // A cursor seen before would loop forever; leave the fact for a later attempt instead.
      if (seen.has(page.nextCursor)) {
        throw new Error('Organization repeated an account membership cursor.');
      }
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  /** Guests read no member, so only owner, admin and member connections of the room qualify. */
  private async relayToOrganization(
    fact: StatusMessageFact,
    organizationId: string,
    memberId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const notice: MemberStatusMessageNotice = {
      id: this.connections.memberStatusMessageNoticeId(organizationId, fact.id),
      type: 'member.status-message-changed.v1',
      at: fact.occurredAt,
      version: fact.version,
      data: { memberId },
    };
    for await (const batch of this.connections.organizationRecipients(organizationId, signal)) {
      signal.throwIfAborted();
      const colleagues = batch.filter(
        ({ session }) => session.organizationId === organizationId && session.role !== 'guest',
      );
      await this.deliverAll(colleagues, signal, (recipient, fence) =>
        this.connections.deliverOrganization(recipient, fence, notice),
      );
    }
  }

  /** Delivers to at most eight recipients at a time and rejects with the first failure. */
  private async deliverAll(
    recipients: readonly RelayRecipient[],
    signal: AbortSignal,
    publish: (recipient: RelayRecipient, fence: string) => Promise<boolean>,
  ): Promise<void> {
    for (let offset = 0; offset < recipients.length; offset += concurrency) {
      signal.throwIfAborted();
      const outcomes = await Promise.allSettled(
        recipients
          .slice(offset, offset + concurrency)
          .map((recipient) => this.deliver(recipient, signal, publish)),
      );
      const failed = outcomes.find((outcome) => outcome.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  }

  /**
   * A refused publish means the registration ended or the visibility epoch moved after the fence
   * was captured. The next fence read tells them apart: an ended registration stops, a still
   * current one is published again at the new fence. Repeated races reject for broker retry.
   */
  private async deliver(
    recipient: RelayRecipient,
    signal: AbortSignal,
    publish: (recipient: RelayRecipient, fence: string) => Promise<boolean>,
  ): Promise<void> {
    for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
      const fence = await this.connections.fence(recipient);
      signal.throwIfAborted();
      if (fence === null) return;
      if (await publish(recipient, fence)) return;
      signal.throwIfAborted();
    }
    throw new Error('Status message delivery kept racing with fence changes.');
  }
  // #endregion
}
