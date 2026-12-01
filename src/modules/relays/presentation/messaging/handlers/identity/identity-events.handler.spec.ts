import {
  USER_STATUS_MESSAGE_CHANGED_V1,
  eventSchemas,
} from '@cadenway/contracts/events/realtime-gateway';
import type { EventConsumers } from '@cadenway/nest-messaging';
import { describe, expect, it, vi } from 'vitest';

import type { RelayStatusMessage } from '../../../../application/use-cases/commands/relay/relay-status-message/relay-status-message.use-case.js';
import { IdentityEventsHandler } from './identity-events.handler.js';

interface CapturedSubscription {
  // #region Properties
  /** Subscription identity, start position, schema and callback. */
  readonly handler: string;
  readonly event: string;
  readonly deliverPolicy?: string;
  readonly schemas: unknown;
  readonly handle: (fact: never, context: { readonly signal: AbortSignal }) => Promise<void>;
  // #endregion
}

function setup(enabled = true) {
  const subscriptions: CapturedSubscription[] = [];
  const consumers = {
    subscribe: vi.fn((subscription: CapturedSubscription) => {
      subscriptions.push(subscription);
      return Promise.resolve();
    }),
  } as unknown as EventConsumers;
  const execute = vi.fn().mockResolvedValue(undefined);
  const statusMessages = { execute } as unknown as RelayStatusMessage;
  return {
    subscriptions,
    execute,
    handler: new IdentityEventsHandler(consumers, statusMessages, enabled),
  };
}

const fact = {
  id: '019A7A10-3B4C-7D5E-8F6A-1B2C3D4E5F60',
  occurredAt: '2026-11-24T09:00:00Z',
  organizationId: null,
  actor: { type: 'user', id: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b30' },
  version: 4,
  userId: '019A5F3C-8D2E-7C4A-9B1F-3E5D7A9C1B30',
  statusMessage: {
    icon: 'users',
    text: 'In a meeting',
    clearAfter: '1-hour',
    clearsAt: '2026-11-24T10:00:00Z',
  },
};

describe('IdentityEventsHandler', () => {
  it('does not subscribe when disabled', async () => {
    const { handler, subscriptions } = setup(false);
    await handler.onApplicationBootstrap();
    expect(subscriptions).toEqual([]);
  });

  it('subscribes its own durable at new facts with the generated realtime validator', async () => {
    const { handler, subscriptions } = setup();
    await handler.onApplicationBootstrap();
    expect(
      subscriptions.map(({ handler: name, event, deliverPolicy, schemas }) => [
        name,
        event,
        deliverPolicy,
        schemas,
      ]),
    ).toEqual([
      ['relay-user-status-message-changed', USER_STATUS_MESSAGE_CHANGED_V1, 'new', eventSchemas],
    ]);
    expect(eventSchemas[USER_STATUS_MESSAGE_CHANGED_V1].safeParse(fact).success).toBe(true);
  });

  it('forwards only the canonical identity, time, version and account, never the message', async () => {
    const { handler, subscriptions, execute } = setup();
    await handler.onApplicationBootstrap();
    const signal = new AbortController().signal;
    await subscriptions[0]?.handle(fact as never, { signal });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      {
        id: '019a7a10-3b4c-7d5e-8f6a-1b2c3d4e5f60',
        occurredAt: '2026-11-24T09:00:00Z',
        version: 4,
        userId: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b30',
      },
      signal,
    );
  });

  it('propagates a failed relay so the fact is redelivered', async () => {
    const { handler, subscriptions, execute } = setup();
    execute.mockRejectedValue(new Error('Organization account memberships are unavailable.'));
    await handler.onApplicationBootstrap();
    await expect(
      subscriptions[0]?.handle(fact as never, { signal: new AbortController().signal }),
    ).rejects.toThrow('Organization account memberships are unavailable.');
  });
});
