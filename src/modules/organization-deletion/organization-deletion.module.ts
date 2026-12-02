import { randomUUID } from 'node:crypto';

import { CONFIG } from '@cadenway/nest-common';
import { ResilientRedisClient } from '@cadenway/nest-common/redis';
import { EventConsumers } from '@cadenway/nest-messaging';
import { Module } from '@nestjs/common';

import { RealtimeClientsModule } from '../../clients/clients.module.js';
import { RealtimeDeletedOrganizationsClient } from '../../clients/realtime-deleted-organizations.client.js';
import type { AppConfig } from '../../config/app-config.js';
import { RedisModule } from '../../infrastructure/redis/redis.module.js';
import { ConnectionModule } from '../connection/connection.module.js';
import { ConnectionRecipients } from '../connection/public/connection/connection-recipients.js';
import { PresenceModule } from '../presence/presence.module.js';
import { ManagePresence } from '../presence/public/presence/manage-presence.js';
import { EraseDeletedOrganization } from './application/use-cases/commands/organization-deletion/erase-deleted-organization/erase-deleted-organization.use-case.js';
import { ErasePendingOrganizations } from './application/use-cases/commands/organization-deletion/erase-pending-organizations/erase-pending-organizations.use-case.js';
import { RecordOrganizationDeletion } from './application/use-cases/commands/organization-deletion/record-organization-deletion/record-organization-deletion.use-case.js';
import { RecoverDeletedOrganizations } from './application/use-cases/commands/organization-deletion/recover-deleted-organizations/recover-deleted-organizations.use-case.js';
import { RedisOrganizationDeletionStore } from './infrastructure/adapters/redis/organization-deletion/redis-organization-deletion-store.adapter.js';
import { OrganizationDeletionWorkerHandler } from './presentation/jobs/handlers/organization-deletion/organization-deletion-worker.handler.js';
import { OrganizationDeletionEventsHandler } from './presentation/messaging/handlers/organization-deletion/organization-deletion-events.handler.js';

/** Applies the deletion of an organization to the gateway behind its rollout switch. */
@Module({
  imports: [RedisModule, ConnectionModule, PresenceModule, RealtimeClientsModule],
  providers: [
    {
      provide: RedisOrganizationDeletionStore,
      inject: [ResilientRedisClient],
      useFactory: (redis: ResilientRedisClient): RedisOrganizationDeletionStore =>
        new RedisOrganizationDeletionStore(redis),
    },
    {
      provide: EraseDeletedOrganization,
      inject: [ConnectionRecipients, ManagePresence, RedisOrganizationDeletionStore],
      useFactory: (
        connections: ConnectionRecipients,
        presence: ManagePresence,
        store: RedisOrganizationDeletionStore,
      ): EraseDeletedOrganization => new EraseDeletedOrganization(connections, presence, store),
    },
    {
      provide: RecordOrganizationDeletion,
      inject: [RedisOrganizationDeletionStore, EraseDeletedOrganization],
      useFactory: (
        store: RedisOrganizationDeletionStore,
        erase: EraseDeletedOrganization,
      ): RecordOrganizationDeletion => new RecordOrganizationDeletion(store, erase, randomUUID),
    },
    {
      provide: OrganizationDeletionEventsHandler,
      inject: [EventConsumers, RecordOrganizationDeletion, CONFIG],
      useFactory: (
        consumers: EventConsumers,
        record: RecordOrganizationDeletion,
        config: AppConfig,
      ): OrganizationDeletionEventsHandler =>
        new OrganizationDeletionEventsHandler(
          consumers,
          record,
          config.REALTIME_ORGANIZATION_DELETION_ENABLED,
        ),
    },
    {
      provide: OrganizationDeletionWorkerHandler,
      inject: [
        RedisOrganizationDeletionStore,
        RealtimeDeletedOrganizationsClient,
        RecordOrganizationDeletion,
        EraseDeletedOrganization,
        CONFIG,
      ],
      useFactory: (
        store: RedisOrganizationDeletionStore,
        organization: RealtimeDeletedOrganizationsClient,
        record: RecordOrganizationDeletion,
        erase: EraseDeletedOrganization,
        config: AppConfig,
      ): OrganizationDeletionWorkerHandler =>
        new OrganizationDeletionWorkerHandler(
          new RecoverDeletedOrganizations(store, organization, record),
          new ErasePendingOrganizations(store, erase, randomUUID),
          config.REALTIME_ORGANIZATION_DELETION_ENABLED,
        ),
    },
  ],
})
export class OrganizationDeletionModule {}
