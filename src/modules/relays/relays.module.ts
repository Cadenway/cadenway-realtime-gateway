import { CONFIG } from '@cadenway/nest-common';
import { EventConsumers, MessagingConnection } from '@cadenway/nest-messaging';
import { Module } from '@nestjs/common';

import { RealtimeClientsModule } from '../../clients/clients.module.js';
import { RealtimeOrganizationClient } from '../../clients/realtime-organization.client.js';
import type { AppConfig } from '../../config/app-config.js';
import { RelayBrokerReadiness } from '../../infrastructure/nats/relay-broker-readiness.js';
import { RealtimeAdmissionGates } from '../../infrastructure/redis/realtime-admission-gates.js';
import { RedisModule } from '../../infrastructure/redis/redis.module.js';
import { ConnectionModule } from '../connection/connection.module.js';
import { ConnectionRecipients } from '../connection/public/connection/connection-recipients.js';
import { ApplyRelayInvalidation } from './application/use-cases/commands/relay/apply-relay-invalidation/apply-relay-invalidation.use-case.js';
import { RelayListTasks } from './application/use-cases/commands/relay/relay-list-tasks/relay-list-tasks.use-case.js';
import { RelayPersonalNotice } from './application/use-cases/commands/relay/relay-personal-notice/relay-personal-notice.use-case.js';
import { RelayStatusMessage } from './application/use-cases/commands/relay/relay-status-message/relay-status-message.use-case.js';
import { RelayTaskChange } from './application/use-cases/commands/relay/relay-task-change/relay-task-change.use-case.js';
import { RelayConnectionsAdapter } from './infrastructure/adapters/connection/relay/relay-connections.adapter.js';
import { IdentityEventsHandler } from './presentation/messaging/handlers/identity/identity-events.handler.js';
import { NotificationEventsHandler } from './presentation/messaging/handlers/notification/notification-events.handler.js';
import {
  OrganizationEventsHandler,
  organizationInvalidationHandlers,
} from './presentation/messaging/handlers/organization/organization-events.handler.js';
import {
  RelayEventsHandler,
  relayInvalidationHandlers,
} from './presentation/messaging/handlers/relay/relay-events.handler.js';

const advisoryStream = 'REALTIME_AUTHORIZATION_ADVISORIES';
const eventStream = 'EVENTS';

/** Wires validated broker facts to current authorization and targeted socket delivery. */
@Module({
  imports: [RedisModule, ConnectionModule, RealtimeClientsModule],
  providers: [
    {
      provide: RelayConnectionsAdapter,
      inject: [ConnectionRecipients],
      useFactory: (connections: ConnectionRecipients): RelayConnectionsAdapter =>
        new RelayConnectionsAdapter(connections),
    },
    {
      provide: RelayListTasks,
      inject: [RelayConnectionsAdapter],
      useFactory: (connections: RelayConnectionsAdapter): RelayListTasks =>
        new RelayListTasks(connections),
    },
    {
      provide: RelayTaskChange,
      inject: [RelayConnectionsAdapter],
      useFactory: (connections: RelayConnectionsAdapter): RelayTaskChange =>
        new RelayTaskChange(connections),
    },
    {
      provide: ApplyRelayInvalidation,
      inject: [RelayConnectionsAdapter],
      useFactory: (connections: RelayConnectionsAdapter): ApplyRelayInvalidation =>
        new ApplyRelayInvalidation(connections),
    },
    {
      provide: RelayEventsHandler,
      inject: [EventConsumers, ApplyRelayInvalidation, RelayTaskChange, CONFIG, RelayListTasks],
      useFactory: (
        consumers: EventConsumers,
        invalidation: ApplyRelayInvalidation,
        changes: RelayTaskChange,
        config: AppConfig,
        listTasks: RelayListTasks,
      ): RelayEventsHandler =>
        new RelayEventsHandler(
          consumers,
          invalidation,
          changes,
          listTasks,
          config.REALTIME_GIT_RELAYS_ENABLED,
        ),
    },
    {
      provide: RelayPersonalNotice,
      inject: [RelayConnectionsAdapter],
      useFactory: (connections: RelayConnectionsAdapter): RelayPersonalNotice =>
        new RelayPersonalNotice(connections),
    },
    {
      provide: NotificationEventsHandler,
      inject: [EventConsumers, RelayPersonalNotice, CONFIG],
      useFactory: (
        consumers: EventConsumers,
        notices: RelayPersonalNotice,
        config: AppConfig,
      ): NotificationEventsHandler =>
        new NotificationEventsHandler(consumers, notices, config.REALTIME_PERSONAL_NOTICES_ENABLED),
    },
    {
      provide: RelayStatusMessage,
      inject: [RelayConnectionsAdapter, RealtimeOrganizationClient],
      useFactory: (
        connections: RelayConnectionsAdapter,
        organization: RealtimeOrganizationClient,
      ): RelayStatusMessage => new RelayStatusMessage(connections, organization),
    },
    {
      provide: IdentityEventsHandler,
      inject: [EventConsumers, RelayStatusMessage, CONFIG],
      useFactory: (
        consumers: EventConsumers,
        statusMessages: RelayStatusMessage,
        config: AppConfig,
      ): IdentityEventsHandler =>
        new IdentityEventsHandler(
          consumers,
          statusMessages,
          config.REALTIME_STATUS_MESSAGE_RELAYS_ENABLED,
        ),
    },
    {
      provide: OrganizationEventsHandler,
      inject: [EventConsumers, ApplyRelayInvalidation, CONFIG],
      useFactory: (
        consumers: EventConsumers,
        invalidation: ApplyRelayInvalidation,
        config: AppConfig,
      ): OrganizationEventsHandler =>
        new OrganizationEventsHandler(
          consumers,
          invalidation,
          config.REALTIME_OWNERSHIP_TRANSFERS_ENABLED,
        ),
    },
    {
      provide: RelayBrokerReadiness,
      inject: [MessagingConnection, EventConsumers, RealtimeAdmissionGates, CONFIG],
      useFactory: (
        connection: MessagingConnection,
        consumers: EventConsumers,
        admission: RealtimeAdmissionGates,
        config: AppConfig,
      ): RelayBrokerReadiness => {
        // An enabled ownership transfer durable gates admission like the role change durable. The
        // latch must cover the advisory subjects of every gating durable of this replica.
        const handlerNames: string[] = [
          ...Object.values(relayInvalidationHandlers),
          ...(config.REALTIME_OWNERSHIP_TRANSFERS_ENABLED
            ? Object.values(organizationInvalidationHandlers)
            : []),
        ];
        const durableNames = handlerNames.map((name) => `realtime-gateway__${name}`);
        const readiness = new RelayBrokerReadiness(
          (listener) => connection.watchAvailability(listener),
          (signal) => consumers.areCaughtUp(handlerNames, signal),
          (signal) =>
            connection.isConsumerAdvisoryStreamClear(
              advisoryStream,
              eventStream,
              durableNames,
              signal,
              // The shared latch may also capture durables this replica does not gate on, so
              // replicas with and without a flagged durable admit during a rolling deploy.
              { subjectMatch: 'covers' },
            ),
        );
        admission.track(
          'broker-relays',
          () => readiness.ready,
          (listener) => readiness.onUnavailable(listener),
        );
        return readiness;
      },
    },
  ],
})
export class RelaysModule {}
