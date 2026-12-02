import { describe, expect, it, vi } from 'vitest';

import { EraseDeletedOrganization } from './erase-deleted-organization.use-case.js';

const atelierNordId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const token = '019a7a10-0000-7000-8000-000000000001';

function fixture(passes: readonly (readonly [number, number])[], completed = true) {
  const remaining = [...passes];
  const calls: string[] = [];
  let current: readonly [number, number] = [0, 0];
  const store = {
    completeErasure: vi.fn(() => {
      calls.push('complete');
      return Promise.resolve(completed);
    }),
    deferErasure: vi.fn(() => Promise.resolve()),
  };
  const erase = new EraseDeletedOrganization(
    {
      closeOrganization: vi.fn(() => {
        current = remaining.shift() ?? [0, 0];
        calls.push('connections');
        return Promise.resolve(current[0]);
      }),
    },
    {
      purgeOrganization: vi.fn(() => {
        calls.push('presence');
        return Promise.resolve(current[1]);
      }),
    },
    store,
  );
  return { erase, store, calls };
}

describe('EraseDeletedOrganization', () => {
  it('completes for the lease holder after a pass that found nothing', async () => {
    const { erase, store, calls } = fixture([
      [2, 5],
      [0, 0],
    ]);
    await expect(erase.execute(atelierNordId, token)).resolves.toBe('erased');
    expect(calls).toEqual(['connections', 'presence', 'connections', 'presence', 'complete']);
    expect(store.completeErasure).toHaveBeenCalledExactlyOnceWith(atelierNordId, token);
  });

  it('records nothing when another attempt took over the lease', async () => {
    const { erase } = fixture([[0, 0]], false);
    await expect(erase.execute(atelierNordId, token)).resolves.toBe('pending');
  });

  it('defers to a later attempt when every pass still removed something', async () => {
    const { erase, store } = fixture([
      [1, 0],
      [0, 1],
      [1, 1],
    ]);
    await expect(erase.execute(atelierNordId, token)).resolves.toBe('pending');
    expect(store.completeErasure).not.toHaveBeenCalled();
    expect(store.deferErasure).toHaveBeenCalledExactlyOnceWith(
      atelierNordId,
      token,
      expect.any(Date),
    );
  });

  it('leaves the erasure pending when a step fails', async () => {
    const completeErasure = vi.fn(() => Promise.resolve(true));
    const erase = new EraseDeletedOrganization(
      { closeOrganization: vi.fn(() => Promise.resolve(0)) },
      { purgeOrganization: vi.fn(() => Promise.reject(new Error('Redis unavailable'))) },
      { completeErasure, deferErasure: vi.fn(() => Promise.resolve()) },
    );
    await expect(erase.execute(atelierNordId, token)).rejects.toThrow('Redis unavailable');
    expect(completeErasure).not.toHaveBeenCalled();
  });
});
