import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  baseUrl,
  createInternalTransportFixture,
  orgId,
  userId,
} from '../../tests/support/realtime-private-client.fixture.js';
import { RealtimeDeletedOrganizationsClient } from './realtime-deleted-organizations.client.js';

const unavailable = 'Organization deleted organizations are unavailable.';

function tombstone(organizationId: string) {
  return {
    organizationId,
    deletedAt: '2026-12-20T09:00:00Z',
    ownerUserId: userId,
    organization: { name: 'Atelier Nord' },
  };
}

describe('RealtimeDeletedOrganizationsClient', () => {
  let upstream: Awaited<ReturnType<typeof createInternalTransportFixture>>;
  beforeAll(async () => {
    upstream = await createInternalTransportFixture('organization-service');
  });

  function organization(fetch: typeof globalThis.fetch): RealtimeDeletedOrganizationsClient {
    return new RealtimeDeletedOrganizationsClient(upstream.client(fetch));
  }

  it('reads a page of tombstones as the gateway system actor outside any organization', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, options) => {
      const request = new Request(input, options);
      expect(request.method).toBe('GET');
      const url = new URL(request.url);
      expect(`${url.origin}${url.pathname}`).toBe(`${baseUrl}/internal/v1/deleted-organizations`);
      expect(Object.fromEntries(url.searchParams)).toEqual({ limit: '100', cursor: 'page-2' });
      const principal = await upstream.verifier.verify(
        request.headers.get('authorization')?.slice(7) ?? '',
      );
      expect(principal).toMatchObject({
        actor: { type: 'system', id: 'realtime-gateway' },
        organizationId: null,
        role: null,
        scopes: [],
      });
      return Response.json({ items: [tombstone(orgId.toUpperCase())], nextCursor: 'page-3' });
    });

    await expect(organization(fetch).deletedOrganizations('page-2')).resolves.toEqual({
      items: [orgId],
      nextCursor: 'page-3',
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('omits the cursor on the first page', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((input, options) => {
      const url = new URL(new Request(input, options).url);
      expect(Object.fromEntries(url.searchParams)).toEqual({ limit: '100' });
      return Promise.resolve(Response.json({ items: [], nextCursor: null }));
    });
    await expect(organization(fetch).deletedOrganizations(null)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('reports a saved cursor the export rejects, never the first page', async () => {
    const problem = (): Response =>
      new Response(
        JSON.stringify({
          type: 'about:blank',
          title: 'Invalid request',
          status: 400,
          code: 'request.invalid',
        }),
        { status: 400, headers: { 'Content-Type': 'application/problem+json' } },
      );
    const rejecting = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() => Promise.resolve(problem()));
    await expect(organization(rejecting).deletedOrganizations('expired-cursor')).resolves.toBe(
      'cursor-rejected',
    );
    await expect(organization(rejecting).deletedOrganizations(null)).rejects.toThrow(unavailable);
  });

  it('refuses a cursor that does not advance or an invalid page', async () => {
    const repeated = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ items: [tombstone(orgId)], nextCursor: 'page-2' }));
    await expect(organization(repeated).deletedOrganizations('page-2')).rejects.toThrow(
      unavailable,
    );
    const invalid = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ items: [{ organizationId: 'x' }], nextCursor: null }));
    await expect(organization(invalid).deletedOrganizations(null)).rejects.toThrow(unavailable);
  });
});
