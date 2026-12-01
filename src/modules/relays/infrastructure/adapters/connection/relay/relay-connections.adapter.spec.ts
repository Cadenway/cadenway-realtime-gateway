import { describe, expect, it, vi } from 'vitest';

import type { ConnectionRecipients } from '../../../../../connection/public/connection/connection-recipients.js';
import type { MemberStatusMessageNotice } from '../../../../application/models/relay/member-status-message-notice.model.js';
import type { PersonalNotice } from '../../../../application/models/relay/personal-notice.model.js';
import { RelayConnectionsAdapter } from './relay-connections.adapter.js';

const organizationId = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const otherOrganizationId = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b99';
const factId = '019a7a10-3b4c-7d5e-8f6a-1b2c3d4e5f60';
const recipient = {
  socketId: 'socket-a',
  session: {
    organizationId,
    userId: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b30',
    memberId: '019a5f3d-1a2b-7c3d-8e4f-5a6b7c8d9e40',
    sessionId: 'session-a',
    sessionVersion: 1,
    expiresAt: Date.parse('2027-11-20T12:00:00Z'),
    role: 'member' as const,
  },
};

function setup() {
  const connections = {
    deliver: vi.fn().mockResolvedValue(true),
    readAccountEverywhere: vi.fn().mockResolvedValue([recipient]),
    scanOrganization: vi.fn(),
  };
  return {
    connections,
    adapter: new RelayConnectionsAdapter(connections as unknown as ConnectionRecipients),
  };
}

describe('RelayConnectionsAdapter status message notices', () => {
  it('derives the contract example ID for the organization notice, stable across redeliveries', () => {
    const { adapter } = setup();
    const id = adapter.memberStatusMessageNoticeId(organizationId, factId);
    expect(id).toBe('0715f805-b71b-57aa-af8f-7507b3fb7344');
    expect(adapter.memberStatusMessageNoticeId(organizationId, factId)).toBe(id);
    expect(adapter.memberStatusMessageNoticeId(otherOrganizationId, factId)).not.toBe(id);
    expect(id).not.toBe(factId);
    expect(adapter.listTasksNoticeId(factId)).not.toBe(id);
  });

  it('keeps the list notice ID derivation unchanged', () => {
    const { adapter } = setup();
    expect(adapter.listTasksNoticeId('019a7005-6f7a-7b8c-9d0e-1f2a3b4c5d4d')).toBe(
      '1081e75b-b260-5900-9f07-b6e619c3d8da',
    );
  });

  it('delivers the personal notice through the member room and the colleague notice through the organization room', async () => {
    const { adapter, connections } = setup();
    const personal: PersonalNotice = {
      id: factId,
      type: 'user.status-message-changed.v1',
      at: '2026-11-24T09:00:00Z',
      version: 4,
      data: {},
    };
    const colleague: MemberStatusMessageNotice = {
      id: '0715f805-b71b-57aa-af8f-7507b3fb7344',
      type: 'member.status-message-changed.v1',
      at: '2026-11-24T09:00:00Z',
      version: 4,
      data: { memberId: recipient.session.memberId },
    };
    await adapter.deliverPersonal(recipient, '5', personal);
    await adapter.deliverOrganization(recipient, '5', colleague);
    expect(connections.deliver.mock.calls).toEqual([
      [recipient, `member:${recipient.session.memberId}`, '5', personal],
      [recipient, `org:${organizationId}`, '5', colleague],
    ]);
  });

  it('reads the account index everywhere and scans one organization room', async () => {
    const { adapter, connections } = setup();
    await expect(adapter.accountRecipientsEverywhere(recipient.session.userId)).resolves.toEqual([
      recipient,
    ]);
    const signal = new AbortController().signal;
    adapter.organizationRecipients(organizationId, signal);
    expect(connections.readAccountEverywhere).toHaveBeenCalledExactlyOnceWith(
      recipient.session.userId,
    );
    expect(connections.scanOrganization).toHaveBeenCalledExactlyOnceWith(organizationId, signal);
  });
});
