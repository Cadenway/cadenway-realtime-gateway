import { describe, expect, it, vi } from 'vitest';

import type { RelayRecipient } from '../../../../models/relay/relay-recipient.model.js';
import type { StatusMessageFact } from '../../../../models/relay/status-message-fact.model.js';
import type { StatusMessageRelayPort } from '../../../../ports/outbound/connection/relay/status-message-relay.port.js';
import type { AccountMembershipsPort } from '../../../../ports/outbound/organization/membership/account-memberships.port.js';
import { RelayStatusMessage } from './relay-status-message.use-case.js';

function recipient(
  socketId: string,
  organizationId: string,
  userId: string,
  memberId: string,
  role: RelayRecipient['session']['role'] = 'member',
): RelayRecipient {
  return {
    socketId,
    session: {
      organizationId,
      userId,
      memberId,
      role,
      sessionId: `session-${socketId}`,
      sessionVersion: 1,
      expiresAt: Date.parse('2027-11-20T12:00:00Z'),
    },
  };
}

const fact = {
  id: 'event-a',
  occurredAt: '2026-11-24T09:00:00Z',
  version: 4,
  userId: 'user-a',
} satisfies StatusMessageFact;

const ownInA = recipient('own-a', 'org-a', 'user-a', 'member-a');
const ownInB = recipient('own-b', 'org-b', 'user-a', 'member-b', 'guest');
const colleagueInA = recipient('colleague-a', 'org-a', 'user-c', 'member-c', 'admin');
const guestInA = recipient('guest-a', 'org-a', 'user-d', 'member-d', 'guest');
const ownerInB = recipient('owner-b', 'org-b', 'user-e', 'member-e', 'owner');

async function* pages(
  ...batches: (readonly RelayRecipient[])[]
): AsyncIterable<readonly RelayRecipient[]> {
  await Promise.resolve();
  for (const batch of batches) yield batch;
}

function setup() {
  const rooms: Record<string, (readonly RelayRecipient[])[]> = {
    'org-a': [[ownInA, colleagueInA, guestInA]],
    'org-b': [[ownInB], [ownerInB]],
  };
  const connections = {
    accountRecipientsEverywhere: vi
      .fn<StatusMessageRelayPort['accountRecipientsEverywhere']>()
      .mockResolvedValue([ownInA, ownInB]),
    organizationRecipients: vi
      .fn<StatusMessageRelayPort['organizationRecipients']>()
      .mockImplementation((organizationId) => pages(...(rooms[organizationId] ?? []))),
    fence: vi.fn<StatusMessageRelayPort['fence']>().mockResolvedValue('5'),
    memberStatusMessageNoticeId: vi
      .fn<StatusMessageRelayPort['memberStatusMessageNoticeId']>()
      .mockImplementation((organizationId, factId) => `notice:${organizationId}:${factId}`),
    deliverPersonal: vi.fn<StatusMessageRelayPort['deliverPersonal']>().mockResolvedValue(true),
    deliverOrganization: vi
      .fn<StatusMessageRelayPort['deliverOrganization']>()
      .mockResolvedValue(true),
  } satisfies StatusMessageRelayPort;
  const memberships = {
    accountMemberships: vi.fn<AccountMembershipsPort['accountMemberships']>().mockResolvedValue({
      items: [
        { organizationId: 'org-a', memberId: 'member-a' },
        { organizationId: 'org-b', memberId: 'member-b' },
      ],
      nextCursor: null,
    }),
  } satisfies AccountMembershipsPort;
  return { connections, memberships, relay: new RelayStatusMessage(connections, memberships) };
}

function organizationDeliveries(
  connections: ReturnType<typeof setup>['connections'],
): [string, string, unknown][] {
  return connections.deliverOrganization.mock.calls.map(([target, fence, notice]) => [
    target.socketId,
    fence,
    notice,
  ]);
}

describe('RelayStatusMessage', () => {
  it('sends the empty personal notice to every own connection, in every organization and role', async () => {
    const { connections, relay } = setup();
    connections.accountRecipientsEverywhere.mockResolvedValue([
      ownInA,
      ownInB,
      recipient('stranger', 'org-a', 'user-z', 'member-z'),
    ]);
    await relay.execute(fact, new AbortController().signal);
    expect(connections.accountRecipientsEverywhere).toHaveBeenCalledExactlyOnceWith('user-a');
    const notice = {
      id: 'event-a',
      type: 'user.status-message-changed.v1',
      at: fact.occurredAt,
      version: 4,
      data: {},
    };
    expect(connections.deliverPersonal.mock.calls).toEqual([
      [ownInA, '5', notice],
      [ownInB, '5', notice],
    ]);
  });

  it('names only the local membership in each organization room and skips guests', async () => {
    const { connections, memberships, relay } = setup();
    await relay.execute(fact, new AbortController().signal);
    expect(memberships.accountMemberships).toHaveBeenCalledExactlyOnceWith(
      'user-a',
      null,
      expect.any(AbortSignal),
    );
    const inA = {
      id: 'notice:org-a:event-a',
      type: 'member.status-message-changed.v1',
      at: fact.occurredAt,
      version: 4,
      data: { memberId: 'member-a' },
    };
    const inB = { ...inA, id: 'notice:org-b:event-a', data: { memberId: 'member-b' } };
    expect(organizationDeliveries(connections)).toEqual([
      ['own-a', '5', inA],
      ['colleague-a', '5', inA],
      ['owner-b', '5', inB],
    ]);
  });

  it('never delivers an organization notice to a connection of another organization', async () => {
    const { connections, memberships, relay } = setup();
    memberships.accountMemberships.mockResolvedValue({
      items: [{ organizationId: 'org-a', memberId: 'member-a' }],
      nextCursor: null,
    });
    connections.organizationRecipients.mockImplementation(() => pages([ownerInB, colleagueInA]));
    await relay.execute(fact, new AbortController().signal);
    expect(organizationDeliveries(connections).map(([socketId]) => socketId)).toEqual([
      'colleague-a',
    ]);
  });

  it('reads every membership page before completing', async () => {
    const { connections, memberships, relay } = setup();
    memberships.accountMemberships
      .mockResolvedValueOnce({
        items: [{ organizationId: 'org-a', memberId: 'member-a' }],
        nextCursor: 'cursor-1',
      })
      .mockResolvedValueOnce({
        items: [{ organizationId: 'org-b', memberId: 'member-b' }],
        nextCursor: null,
      });
    await relay.execute(fact, new AbortController().signal);
    expect(memberships.accountMemberships.mock.calls.map(([, cursor]) => cursor)).toEqual([
      null,
      'cursor-1',
    ]);
    expect(connections.organizationRecipients.mock.calls.map(([id]) => id)).toEqual([
      'org-a',
      'org-b',
    ]);
  });

  it('rejects a membership cursor that repeats, leaving the fact for redelivery', async () => {
    const { memberships, relay } = setup();
    memberships.accountMemberships.mockResolvedValue({ items: [], nextCursor: 'cursor-1' });
    await expect(relay.execute(fact, new AbortController().signal)).rejects.toThrow(
      'Organization repeated an account membership cursor.',
    );
    expect(memberships.accountMemberships).toHaveBeenCalledTimes(2);
  });

  it('completes without delivery when the account and its organizations have no ready connection', async () => {
    const { connections, relay } = setup();
    connections.accountRecipientsEverywhere.mockResolvedValue([]);
    connections.organizationRecipients.mockImplementation(() => pages());
    await expect(relay.execute(fact, new AbortController().signal)).resolves.toBeUndefined();
    expect(connections.deliverPersonal).not.toHaveBeenCalled();
    expect(connections.deliverOrganization).not.toHaveBeenCalled();
  });

  it('skips a connection whose fence is no longer current', async () => {
    const { connections, relay } = setup();
    connections.fence.mockImplementation((target) =>
      Promise.resolve(
        target.socketId === 'own-b' || target.socketId === 'colleague-a' ? null : '5',
      ),
    );
    await relay.execute(fact, new AbortController().signal);
    expect(connections.deliverPersonal.mock.calls.map(([target]) => target.socketId)).toEqual([
      'own-a',
    ]);
    expect(organizationDeliveries(connections).map(([socketId]) => socketId)).toEqual([
      'own-a',
      'owner-b',
    ]);
  });

  it('publishes again at a newer fence and stops once the registration ended', async () => {
    const { connections, relay } = setup();
    connections.accountRecipientsEverywhere.mockResolvedValue([ownInA]);
    connections.fence.mockResolvedValueOnce('5').mockResolvedValueOnce('6');
    connections.deliverPersonal.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await relay.execute(fact, new AbortController().signal);
    expect(connections.deliverPersonal.mock.calls.map(([, fence]) => fence)).toEqual(['5', '6']);

    connections.deliverPersonal.mockClear();
    connections.fence.mockResolvedValueOnce('5').mockResolvedValueOnce(null);
    connections.deliverPersonal.mockResolvedValueOnce(false);
    await relay.execute(fact, new AbortController().signal);
    expect(connections.deliverPersonal).toHaveBeenCalledOnce();
  });

  it('fails for redelivery after repeated fence races', async () => {
    const { connections, relay } = setup();
    connections.deliverOrganization.mockResolvedValue(false);
    await expect(relay.execute(fact, new AbortController().signal)).rejects.toThrow(
      'Status message delivery kept racing with fence changes.',
    );
  });

  it.each([
    ['the connection lookup', 'accountRecipientsEverywhere'],
    ['the fence check', 'fence'],
  ] as const)('fails for redelivery when %s is unavailable', async (_case, method) => {
    const { connections, relay } = setup();
    connections[method].mockRejectedValue(new Error('Redis socket registry is unavailable.'));
    await expect(relay.execute(fact, new AbortController().signal)).rejects.toThrow(
      'Redis socket registry is unavailable.',
    );
    expect(connections.deliverOrganization).not.toHaveBeenCalled();
  });

  it('fails for redelivery when the membership lookup is unavailable', async () => {
    const { connections, memberships, relay } = setup();
    memberships.accountMemberships.mockRejectedValue(
      new Error('Organization account memberships are unavailable.'),
    );
    await expect(relay.execute(fact, new AbortController().signal)).rejects.toThrow(
      'Organization account memberships are unavailable.',
    );
    expect(connections.deliverOrganization).not.toHaveBeenCalled();
  });

  it('fails for redelivery when an organization room cannot be read', async () => {
    const { connections, relay } = setup();
    connections.organizationRecipients.mockImplementation(async function* () {
      await Promise.resolve();
      yield* [];
      throw new Error('Incomplete realtime recipient page.');
    });
    await expect(relay.execute(fact, new AbortController().signal)).rejects.toThrow(
      'Incomplete realtime recipient page.',
    );
  });

  it('stops before any lookup when the delivery is already cancelled', async () => {
    const { connections, memberships, relay } = setup();
    await expect(relay.execute(fact, AbortSignal.abort())).rejects.toThrow();
    expect(connections.accountRecipientsEverywhere).not.toHaveBeenCalled();
    expect(memberships.accountMemberships).not.toHaveBeenCalled();
  });
});
