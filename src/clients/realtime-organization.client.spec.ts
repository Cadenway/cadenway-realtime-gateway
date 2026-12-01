import { describe, beforeAll, expect, it, vi } from 'vitest';

import {
  baseUrl,
  createInternalTransportFixture,
  orgId,
  userId,
} from '../../tests/support/realtime-private-client.fixture.js';
import { RealtimeOrganizationClient } from './realtime-organization.client.js';

const memberId = '019a5f3d-1a2b-7c3d-8e4f-5a6b7c8d9e40';
const otherOrgId = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b99';
const otherMemberId = '019a5f3d-1a2b-7c3d-8e4f-5a6b7c8d9e41';
const unavailable = 'Organization account memberships are unavailable.';

describe('RealtimeOrganizationClient account memberships', () => {
  let upstream: Awaited<ReturnType<typeof createInternalTransportFixture>>;
  beforeAll(async () => {
    upstream = await createInternalTransportFixture('organization-service');
  });

  function organization(fetch: typeof globalThis.fetch): RealtimeOrganizationClient {
    return new RealtimeOrganizationClient(upstream.client(fetch));
  }

  it('reads a page as the gateway system actor outside any organization', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, options) => {
      const request = new Request(input, options);
      expect(request.method).toBe('GET');
      const url = new URL(request.url);
      expect(`${url.origin}${url.pathname}`).toBe(
        `${baseUrl}/internal/v1/users/${userId}/memberships`,
      );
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
      return Response.json({
        items: [
          { organizationId: orgId.toUpperCase(), memberId: memberId.toUpperCase() },
          { organizationId: otherOrgId, memberId: otherMemberId },
        ],
        nextCursor: 'page-3',
      });
    });

    await expect(
      organization(fetch).accountMemberships(userId.toUpperCase(), 'page-2'),
    ).resolves.toEqual({
      items: [
        { organizationId: orgId, memberId },
        { organizationId: otherOrgId, memberId: otherMemberId },
      ],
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
    await expect(organization(fetch).accountMemberships(userId, null)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it.each([
    ['an unavailable service', () => new Response(null, { status: 503 })],
    ['a 404', () => new Response(null, { status: 404 })],
    ['an extra field', () => Response.json({ items: [], nextCursor: null, total: 0 })],
    [
      'an invalid membership',
      () => Response.json({ items: [{ organizationId: 'x', memberId }], nextCursor: null }),
    ],
    ['a cursor that does not advance', () => Response.json({ items: [], nextCursor: 'page-2' })],
  ])('rejects %s so the fact is redelivered', async (_case, response) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() => Promise.resolve(response()));
    await expect(organization(fetch).accountMemberships(userId, 'page-2')).rejects.toThrow(
      unavailable,
    );
  });

  it('refuses a malformed account without calling Organization', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(organization(fetch).accountMemberships('not-a-user', null)).rejects.toThrow(
      unavailable,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
