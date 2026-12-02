import {
  ORGANIZATION_DELETED_V1,
  ORGANIZATION_DELETION_CANCELLED_V1,
  ORGANIZATION_DELETION_SCHEDULED_V1,
  eventSchemas,
} from '@cadenway/contracts/events/organization-service';
import type { EventConsumers } from '@cadenway/nest-messaging';
import type { OnApplicationBootstrap } from '@nestjs/common';

import type { RecordOrganizationDeletion } from '../../../../application/use-cases/commands/organization-deletion/record-organization-deletion/record-organization-deletion.use-case.js';

/** Local handler names; the durables are `realtime-gateway__<handler>`. */
export const organizationDeletionHandlers = {
  scheduled: 'record-organization-deletion-scheduled',
  cancelled: 'record-organization-deletion-cancelled',
  deleted: 'record-organization-deleted',
} as const;

/**
 * Subscribes to the three deletion facts of organization-service, read with its validators of the
 * installed contracts: `asyncapi/realtime-gateway.yaml` of `@cadenway/contracts` 0.56.0 does not
 * list these channels; the organization-service document plans them for the gateway. The durables
 * read the retained history, use the default redelivery schedule and do not gate admission: the
 * sockets of the organization already left through `session.organization-changed.v1`.
 */
export class OrganizationDeletionEventsHandler implements OnApplicationBootstrap {
  // #region Constructor
  /** Binds JetStream deliveries to the deletion state; disabled until the broker grants them. */
  public constructor(
    private readonly consumers: Pick<EventConsumers, 'subscribe'>,
    private readonly record: Pick<RecordOrganizationDeletion, 'execute'>,
    private readonly enabled = false,
  ) {}
  // #endregion

  // #region Methods
  /** Starts the three durables; a failed erasure leaves the fact for redelivery. */
  public async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    await this.consumers.subscribe({
      handler: organizationDeletionHandlers.scheduled,
      schemas: eventSchemas,
      event: ORGANIZATION_DELETION_SCHEDULED_V1,
      deliverPolicy: 'all',
      handle: async (fact, { signal }) => {
        signal.throwIfAborted();
        await this.record.execute(
          fact.organizationId,
          { kind: 'scheduled', sequence: fact.deletionSequence },
          signal,
        );
      },
    });
    await this.consumers.subscribe({
      handler: organizationDeletionHandlers.cancelled,
      schemas: eventSchemas,
      event: ORGANIZATION_DELETION_CANCELLED_V1,
      deliverPolicy: 'all',
      handle: async (fact, { signal }) => {
        signal.throwIfAborted();
        await this.record.execute(
          fact.organizationId,
          { kind: 'cancelled', sequence: fact.deletionSequence },
          signal,
        );
      },
    });
    await this.consumers.subscribe({
      handler: organizationDeletionHandlers.deleted,
      schemas: eventSchemas,
      event: ORGANIZATION_DELETED_V1,
      deliverPolicy: 'all',
      handle: async (fact, { signal }) => {
        signal.throwIfAborted();
        await this.record.execute(
          fact.organizationId,
          { kind: 'deleted', sequence: fact.deletionSequence },
          signal,
        );
      },
    });
  }
  // #endregion
}
