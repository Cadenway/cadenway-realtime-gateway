import { describe, expect, it, vi } from 'vitest';

import type { OrganizationDeletionStore } from '../../../../ports/outbound/redis/organization-deletion/organization-deletion-store.port.js';
import type { EraseDeletedOrganization } from '../erase-deleted-organization/erase-deleted-organization.use-case.js';
import { RecordOrganizationDeletion } from './record-organization-deletion.use-case.js';

const atelierNordId = '01938F6E-6D1A-7C3E-9A51-2F0C4B8D7E10';
const organization = atelierNordId.toLowerCase();

function fixture(
  outcome: Awaited<ReturnType<OrganizationDeletionStore['apply']>>,
  leased: string | null = organization,
) {
  const apply = vi.fn<OrganizationDeletionStore['apply']>().mockResolvedValue(outcome);
  const claimErasure = vi.fn<OrganizationDeletionStore['claimErasure']>().mockResolvedValue(leased);
  const erase = vi.fn<EraseDeletedOrganization['execute']>().mockResolvedValue('erased');
  return {
    apply,
    claimErasure,
    erase,
    record: new RecordOrganizationDeletion(
      { apply, claimErasure },
      { execute: erase },
      () => '019a7a10-0000-7000-8000-000000000009',
    ),
  };
}

describe('RecordOrganizationDeletion', () => {
  it('records a scheduling by its sequence without erasing anything', async () => {
    const { apply, claimErasure, erase, record } = fixture({
      applied: true,
      erasurePending: false,
    });
    await expect(record.execute(atelierNordId, { kind: 'scheduled', sequence: 1 })).resolves.toBe(
      'applied',
    );
    expect(apply).toHaveBeenCalledExactlyOnceWith(organization, {
      kind: 'scheduled',
      sequence: 1,
    });
    expect(claimErasure).not.toHaveBeenCalled();
    expect(erase).not.toHaveBeenCalled();
  });

  it('erases the organization at the final deletion under its lease', async () => {
    const { claimErasure, erase, record } = fixture({ applied: true, erasurePending: true });
    await expect(record.execute(atelierNordId, { kind: 'deleted', sequence: 3 })).resolves.toBe(
      'applied',
    );
    const token = claimErasure.mock.calls[0]?.[0];
    expect(claimErasure.mock.calls[0]).toEqual([token, organization]);
    expect(erase).toHaveBeenCalledExactlyOnceWith(organization, token, undefined);
  });

  it('leaves an erasure leased to another attempt to its holder', async () => {
    const { erase, record } = fixture({ applied: false, erasurePending: true }, null);
    await expect(record.execute(atelierNordId, { kind: 'deleted', sequence: 3 })).resolves.toBe(
      'ignored',
    );
    expect(erase).not.toHaveBeenCalled();
  });

  it('propagates a failed erasure so that the fact is delivered again', async () => {
    const { erase, record } = fixture({ applied: true, erasurePending: true });
    const failure = new Error('Redis socket registry is unavailable.');
    erase.mockRejectedValueOnce(failure);
    await expect(record.execute(atelierNordId, { kind: 'deleted', sequence: 3 })).rejects.toBe(
      failure,
    );
  });

  it('refuses a transition without a valid sequence before touching the store', async () => {
    const { apply, record } = fixture({ applied: false, erasurePending: false });
    await expect(
      record.execute(atelierNordId, { kind: 'cancelled', sequence: null }),
    ).rejects.toThrow(RangeError);
    await expect(record.execute(atelierNordId, { kind: 'scheduled', sequence: 0 })).rejects.toThrow(
      RangeError,
    );
    expect(apply).not.toHaveBeenCalled();
  });
});
