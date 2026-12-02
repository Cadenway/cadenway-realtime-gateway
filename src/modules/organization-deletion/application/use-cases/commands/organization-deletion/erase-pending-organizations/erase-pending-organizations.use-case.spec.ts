import { describe, expect, it, vi } from 'vitest';

import type { OrganizationDeletionStore } from '../../../../ports/outbound/redis/organization-deletion/organization-deletion-store.port.js';
import type { EraseDeletedOrganization } from '../erase-deleted-organization/erase-deleted-organization.use-case.js';
import { ErasePendingOrganizations } from './erase-pending-organizations.use-case.js';

const atelierNordId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';

describe('ErasePendingOrganizations', () => {
  it('stays idle without a due erasure', async () => {
    const claimErasure = vi.fn<OrganizationDeletionStore['claimErasure']>().mockResolvedValue(null);
    const execute = vi.fn<EraseDeletedOrganization['execute']>();
    await expect(
      new ErasePendingOrganizations({ claimErasure }, { execute }, () => 'lease-token').execute(),
    ).resolves.toBe('idle');
    expect(execute).not.toHaveBeenCalled();
  });

  it('erases the oldest due organization under the token of its lease', async () => {
    const claimErasure = vi
      .fn<OrganizationDeletionStore['claimErasure']>()
      .mockResolvedValue(atelierNordId);
    const execute = vi.fn<EraseDeletedOrganization['execute']>().mockResolvedValue('erased');
    await expect(
      new ErasePendingOrganizations({ claimErasure }, { execute }, () => 'lease-token').execute(),
    ).resolves.toBe('erased');
    const token = claimErasure.mock.calls[0]?.[0];
    expect(claimErasure.mock.calls[0]).toEqual([token]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(atelierNordId, token, undefined);
  });
});
