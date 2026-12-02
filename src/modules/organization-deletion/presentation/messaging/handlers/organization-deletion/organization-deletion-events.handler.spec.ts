import { validateEvent } from '@cadenway/nest-messaging';
import type {
  EventContext,
  EventNameOf,
  EventSchemas,
  EventSubscription,
} from '@cadenway/nest-messaging';
import { describe, expect, it, vi } from 'vitest';

import type { RecordOrganizationDeletion } from '../../../../application/use-cases/commands/organization-deletion/record-organization-deletion/record-organization-deletion.use-case.js';
import {
  OrganizationDeletionEventsHandler,
  organizationDeletionHandlers,
} from './organization-deletion-events.handler.js';

const atelierNordId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const camilleMartinId = '01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24';
const deletionId = '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f11';
const facts = {
  [organizationDeletionHandlers.scheduled]: {
    id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f21',
    occurredAt: '2026-11-20T09:00:00Z',
    organizationId: atelierNordId,
    actor: { type: 'user', id: camilleMartinId },
    version: 5,
    deletionId,
    deletionSequence: 1,
    deleteAt: '2026-12-20T09:00:00Z',
    organization: { name: 'Atelier Nord' },
  },
  [organizationDeletionHandlers.cancelled]: {
    id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f22',
    occurredAt: '2026-11-21T09:00:00Z',
    organizationId: atelierNordId,
    actor: { type: 'user', id: camilleMartinId },
    version: 6,
    deletionId,
    deletionSequence: 2,
  },
  [organizationDeletionHandlers.deleted]: {
    id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f23',
    occurredAt: '2026-12-20T09:00:00Z',
    organizationId: atelierNordId,
    actor: { type: 'system', id: 'organization-service' },
    version: 7,
    deletionId,
    deletionSequence: 3,
    ownerUserId: camilleMartinId,
    organization: { name: 'Atelier Nord' },
  },
};

async function bindings(enabled = true) {
  const execute = vi.fn<RecordOrganizationDeletion['execute']>().mockResolvedValue('applied');
  const registered = new Map<string, { event: string; deliverPolicy: 'all' | 'new' | undefined }>();
  const callbacks = new Map<string, (input: unknown, context: EventContext) => Promise<void>>();
  await new OrganizationDeletionEventsHandler(
    {
      subscribe<TSchemas extends EventSchemas, TName extends EventNameOf<TSchemas>>(
        input: EventSubscription<TSchemas, TName>,
      ): Promise<void> {
        registered.set(input.handler, { event: input.event, deliverPolicy: input.deliverPolicy });
        callbacks.set(input.handler, (payload, context) =>
          input.handle(validateEvent(input.schemas, input.event, payload), context),
        );
        return Promise.resolve();
      },
    },
    { execute },
    enabled,
  ).onApplicationBootstrap();
  const deliver = async (
    handler: string,
    payload: unknown,
    signal = new AbortController().signal,
  ) => {
    const callback = callbacks.get(handler);
    if (callback === undefined) throw new Error('The test handler was not registered.');
    await callback(payload, {
      deliveryCount: 1,
      streamSequence: 12,
      redelivered: false,
      claimVersion: () => Promise.reject(new Error('Deletion orders by deletionSequence.')),
      signal,
    });
  };
  return { execute, registered, deliver };
}

describe('organization deletion event bindings', () => {
  it('subscribes nothing while the deletion is disabled', async () => {
    const { registered } = await bindings(false);
    expect(registered.size).toBe(0);
  });

  it('registers the three deletion durables from the start of the stream', async () => {
    const { registered } = await bindings();
    expect(Object.fromEntries(registered)).toEqual({
      'record-organization-deletion-scheduled': {
        event: 'organization.deletion-scheduled.v1',
        deliverPolicy: 'all',
      },
      'record-organization-deletion-cancelled': {
        event: 'organization.deletion-cancelled.v1',
        deliverPolicy: 'all',
      },
      'record-organization-deleted': { event: 'organization.deleted.v1', deliverPolicy: 'all' },
    });
  });

  it.each([
    [organizationDeletionHandlers.scheduled, 'scheduled', 1],
    [organizationDeletionHandlers.cancelled, 'cancelled', 2],
    [organizationDeletionHandlers.deleted, 'deleted', 3],
  ] as const)('records %s by its deletion sequence', async (handler, kind, sequence) => {
    const { execute, deliver } = await bindings();
    await deliver(handler, facts[handler]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      atelierNordId,
      { kind, sequence },
      expect.any(AbortSignal),
    );
  });

  it('rejects malformed and cancelled deliveries before recording anything', async () => {
    const { execute, deliver } = await bindings();
    const deleted = facts[organizationDeletionHandlers.deleted];
    await expect(
      deliver(organizationDeletionHandlers.deleted, { ...deleted, deletionSequence: 0 }),
    ).rejects.toThrow();
    await expect(
      deliver(organizationDeletionHandlers.deleted, deleted, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
