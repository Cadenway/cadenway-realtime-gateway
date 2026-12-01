import {
  ORGANIZATION_OWNERSHIP_TRANSFERRED_V1,
  eventSchemas,
} from '@cadenway/contracts/events/organization-service';
import type { EventConsumers } from '@cadenway/nest-messaging';
import { describe, expect, it, vi } from 'vitest';

import type { RelayInvalidationPort } from '../../../../application/ports/outbound/connection/relay/relay-invalidation.port.js';
import { ApplyRelayInvalidation } from '../../../../application/use-cases/commands/relay/apply-relay-invalidation/apply-relay-invalidation.use-case.js';
import { invalidationRedelivery } from '../relay/relay-events.handler.js';
import { OrganizationEventsHandler } from './organization-events.handler.js';

interface CapturedSubscription {
  // #region Properties
  /** Subscription identity, start position, retry schedule, schema and callback. */
  readonly handler: string;
  readonly event: string;
  readonly deliverPolicy?: string;
  readonly redelivery?: unknown;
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
  const connections = {
    revokeSession: vi.fn().mockResolvedValue(undefined),
    switchSession: vi.fn().mockResolvedValue(undefined),
    removeMember: vi.fn().mockResolvedValue(undefined),
    changeMemberRole: vi.fn().mockResolvedValue(undefined),
    invalidateScope: vi.fn().mockResolvedValue(undefined),
    invalidateTaskRoom: vi.fn().mockResolvedValue(undefined),
  } satisfies RelayInvalidationPort;
  return {
    subscriptions,
    connections,
    handler: new OrganizationEventsHandler(
      consumers,
      new ApplyRelayInvalidation(connections),
      enabled,
    ),
  };
}

const fact = {
  id: '019A6F60-4E5F-7A6B-8C7D-9E0F1A2B3C70',
  occurredAt: '2026-11-30T10:00:00Z',
  organizationId: '019A5F3C-8D2E-7C4A-9B1F-3E5D7A9C1B2F',
  actor: { type: 'user', id: '019a5f3c-9e1f-7b2a-8c3d-4e5f6a7b8c31' },
  version: 7,
  transferId: '019a6f60-4e5f-7a6b-8c7d-9e0f1a2b3c51',
  newOwner: {
    memberId: '019A5F3D-1A2B-7C3D-8E4F-5A6B7C8D9E52',
    userId: '019a5f3c-9e1f-7b2a-8c3d-4e5f6a7b8c31',
    role: 'owner',
    previousRole: 'admin',
    membershipVersion: 4,
  },
  previousOwner: {
    memberId: '019A5F3D-1A2B-7C3D-8E4F-5A6B7C8D9E51',
    userId: '019a5f3c-c4d5-7e6f-8a7b-9c0d1e2f3a45',
    role: 'admin',
    previousRole: 'owner',
    membershipVersion: 2,
  },
};

describe('OrganizationEventsHandler', () => {
  it('does not subscribe when disabled', async () => {
    const { handler, subscriptions } = setup(false);
    await handler.onApplicationBootstrap();
    expect(subscriptions).toEqual([]);
  });

  it('reads every retained transfer through its own durable with the invalidation schedule', async () => {
    const { handler, subscriptions } = setup();
    await handler.onApplicationBootstrap();
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({
      handler: 'relay-organization-ownership-transferred',
      event: ORGANIZATION_OWNERSHIP_TRANSFERRED_V1,
      schemas: eventSchemas,
      redelivery: invalidationRedelivery,
    });
    expect(subscriptions[0]?.deliverPolicy).toBeUndefined();
  });

  it('applies both memberships as role changes of their own versions in the organization', async () => {
    const { handler, subscriptions, connections } = setup();
    await handler.onApplicationBootstrap();
    await subscriptions[0]?.handle(fact as never, { signal: new AbortController().signal });
    expect(connections.changeMemberRole.mock.calls).toEqual([
      ['019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f', '019a5f3d-1a2b-7c3d-8e4f-5a6b7c8d9e52', 4, 'owner'],
      ['019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f', '019a5f3d-1a2b-7c3d-8e4f-5a6b7c8d9e51', 2, 'admin'],
    ]);
    expect(connections.removeMember).not.toHaveBeenCalled();
  });

  it('leaves the fact for redelivery when the second fence fails, then reapplies both', async () => {
    const { handler, subscriptions, connections } = setup();
    await handler.onApplicationBootstrap();
    connections.changeMemberRole
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Redis socket registry is unavailable.'));
    const signal = new AbortController().signal;
    await expect(subscriptions[0]?.handle(fact as never, { signal })).rejects.toThrow(
      'Redis socket registry is unavailable.',
    );
    expect(connections.changeMemberRole).toHaveBeenCalledTimes(2);

    await subscriptions[0]?.handle(fact as never, { signal });
    const versions: unknown[] = connections.changeMemberRole.mock.calls
      .slice(2)
      .map((call: unknown[]) => call[2]);
    expect(versions).toEqual([4, 2]);
  });

  it('applies nothing once the delivery is aborted', async () => {
    const { handler, subscriptions, connections } = setup();
    await handler.onApplicationBootstrap();
    const controller = new AbortController();
    controller.abort();
    await expect(
      subscriptions[0]?.handle(fact as never, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(connections.changeMemberRole).not.toHaveBeenCalled();
  });
});
