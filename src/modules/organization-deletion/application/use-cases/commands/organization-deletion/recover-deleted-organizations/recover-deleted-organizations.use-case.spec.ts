import { describe, expect, it, vi } from 'vitest';

import type { DeletedOrganizationReader } from '../../../../ports/outbound/organization/organization-deletion/deleted-organization-reader.port.js';
import type { RecordOrganizationDeletion } from '../record-organization-deletion/record-organization-deletion.use-case.js';
import { RecoverDeletedOrganizations } from './recover-deleted-organizations.use-case.js';

const atelierNordId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const studioPivotId = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const input = {
  leaseUntil: new Date('2026-12-20T09:02:00Z'),
  rescanAt: new Date('2026-12-20T09:10:00Z'),
  nextFullScanAt: new Date('2026-12-21T09:00:00Z'),
};

function fixture(cursor: string | null | undefined) {
  const store = {
    claimRecoveryScan: vi.fn(() => Promise.resolve(cursor === undefined ? null : { cursor })),
    saveRecoveryScan: vi.fn(() => Promise.resolve()),
  };
  const deletedOrganizations = vi.fn<DeletedOrganizationReader['deletedOrganizations']>();
  const record = vi.fn<RecordOrganizationDeletion['execute']>().mockResolvedValue('applied');
  return {
    store,
    deletedOrganizations,
    record,
    recover: new RecoverDeletedOrganizations(store, { deletedOrganizations }, { execute: record }),
  };
}

describe('RecoverDeletedOrganizations', () => {
  it('reads nothing while the scan is not due', async () => {
    const { recover, deletedOrganizations } = fixture(undefined);
    await expect(recover.execute(input)).resolves.toBe('idle');
    expect(deletedOrganizations).not.toHaveBeenCalled();
  });

  it('records each tombstone as a final deletion and continues from the next cursor', async () => {
    const { recover, store, deletedOrganizations, record } = fixture(null);
    deletedOrganizations.mockResolvedValueOnce({
      items: [studioPivotId, atelierNordId],
      nextCursor: 'page-2',
    });
    await expect(recover.execute(input)).resolves.toBe('continued');
    expect(deletedOrganizations).toHaveBeenCalledWith(null, undefined);
    expect(record.mock.calls).toEqual([
      [studioPivotId, { kind: 'deleted', sequence: null }, undefined],
      [atelierNordId, { kind: 'deleted', sequence: null }, undefined],
    ]);
    expect(store.saveRecoveryScan).toHaveBeenCalledExactlyOnceWith(null, 'page-2', null);
  });

  it('keeps the cursor of the last page and schedules the next scan', async () => {
    const { recover, store, deletedOrganizations } = fixture('page-2');
    deletedOrganizations.mockResolvedValueOnce({ items: [atelierNordId], nextCursor: null });
    await expect(recover.execute(input)).resolves.toBe('caught-up');
    expect(deletedOrganizations).toHaveBeenCalledWith('page-2', undefined);
    expect(store.saveRecoveryScan).toHaveBeenCalledExactlyOnceWith(
      'page-2',
      'page-2',
      input.rescanAt,
    );
  });

  it('passes the next full rescan time when claiming the scan', async () => {
    const { recover, store, deletedOrganizations } = fixture(null);
    deletedOrganizations.mockResolvedValueOnce({ items: [], nextCursor: null });
    await recover.execute(input);
    expect(store.claimRecoveryScan).toHaveBeenCalledWith(input.leaseUntil, input.nextFullScanAt);
  });

  it('restarts from the first page when the export rejects the saved cursor', async () => {
    const { recover, store, deletedOrganizations, record } = fixture('expired-cursor');
    deletedOrganizations.mockResolvedValueOnce('cursor-rejected');
    await expect(recover.execute(input)).resolves.toBe('restarted');
    expect(record).not.toHaveBeenCalled();
    expect(store.saveRecoveryScan).toHaveBeenCalledExactlyOnceWith('expired-cursor', null, null);
  });

  it('keeps the position when an erasure of the page fails', async () => {
    const { recover, store, deletedOrganizations, record } = fixture(null);
    deletedOrganizations.mockResolvedValueOnce({ items: [atelierNordId], nextCursor: null });
    record.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(recover.execute(input)).rejects.toThrow('Redis unavailable');
    expect(store.saveRecoveryScan).not.toHaveBeenCalled();
  });
});
