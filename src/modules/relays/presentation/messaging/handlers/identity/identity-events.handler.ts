import {
  USER_STATUS_MESSAGE_CHANGED_V1,
  eventSchemas,
} from '@cadenway/contracts/events/realtime-gateway';
import type { EventConsumers } from '@cadenway/nest-messaging';
import type { OnApplicationBootstrap } from '@nestjs/common';

import type { RelayStatusMessage } from '../../../../application/use-cases/commands/relay/relay-status-message/relay-status-message.use-case.js';

/** Durable consumer names of the Identity notice relays, granted separately by the broker. */
export const identityNoticeHandlers = {
  statusMessageChanged: 'relay-user-status-message-changed',
} as const;

/**
 * Subscribes to the Identity facts the realtime contract consumes for notices. The payload is
 * read with the generated realtime validator; its status message text never leaves the handler.
 */
export class IdentityEventsHandler implements OnApplicationBootstrap {
  // #region Constructor
  /** Binds JetStream deliveries to status message notices; disabled until the broker grants them. */
  public constructor(
    private readonly consumers: EventConsumers,
    private readonly statusMessages: RelayStatusMessage,
    private readonly enabled = false,
  ) {}
  // #endregion

  // #region Methods
  /**
   * Starts the durable at new facts when first created, so enabling it does not replay retained
   * history. A failed lookup or fence check leaves the fact for redelivery.
   */
  public async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    await this.consumers.subscribe({
      handler: identityNoticeHandlers.statusMessageChanged,
      deliverPolicy: 'new',
      schemas: eventSchemas,
      event: USER_STATUS_MESSAGE_CHANGED_V1,
      handle: (fact, { signal }) =>
        this.statusMessages.execute(
          {
            id: fact.id.toLowerCase(),
            occurredAt: fact.occurredAt,
            version: fact.version,
            userId: fact.userId.toLowerCase(),
          },
          signal,
        ),
    });
  }
  // #endregion
}
