import type { RealtimeSession } from '@cadenway/contracts/types/internal/identity-service';
import {
  GetSearchMembershipInternalResponse,
  ListAccountMembershipsInternalParams,
  ListAccountMembershipsInternalQueryParams,
  ListAccountMembershipsInternalResponse,
} from '@cadenway/contracts/validators/internal/organization-service';
import type { InternalHttpClient, InternalRequestInit } from '@cadenway/nest-common';

import { bindInternalFetch, readInternalJson } from '../infrastructure/http/internal-json.js';
import { getOrganizationServiceInternalRoutes } from './generated/organization-service.js';

const membershipsUnavailable = 'Organization account memberships are unavailable.';
const accountMembershipsPageSize = 100;

/** One page of an account's active memberships, each named only by its own organization. */
export interface RealtimeAccountMembershipPage {
  // #region Properties
  /** The membership of the account in each listed organization, in canonical lower case. */
  readonly items: readonly { readonly organizationId: string; readonly memberId: string }[];

  /** Opaque cursor of the next page, or null on the last page. */
  readonly nextCursor: string | null;
  // #endregion
}

/** Reads Organization's current proof for the socket's signed account and tenant. */
export class RealtimeOrganizationClient {
  // #region Properties
  /** Organization routes bound to the signed HTTP client. */
  private readonly routes: ReturnType<typeof getOrganizationServiceInternalRoutes>;
  // #endregion

  // #region Constructor
  /** Binds the upstream client without exposing any credential. */
  public constructor(http: InternalHttpClient) {
    this.routes = getOrganizationServiceInternalRoutes(bindInternalFetch(http));
  }
  // #endregion

  // #region Methods
  /** Requires the socket's current membership and the SAML source membership, when present. */
  public async matches(
    session: Pick<
      RealtimeSession,
      'userId' | 'organizationId' | 'memberId' | 'role' | 'samlSourceMembership'
    >,
  ): Promise<boolean> {
    const current = await this.read(session.userId, session.organizationId);
    if (current?.memberId !== session.memberId || current.role !== session.role) {
      return false;
    }
    const source = session.samlSourceMembership;
    if (source === undefined) return true;
    if (source.organizationId === session.organizationId)
      return current.memberId === source.memberId;
    const membership = await this.read(session.userId, source.organizationId);
    return membership !== null && membership.memberId === source.memberId;
  }

  /**
   * Reads one page of the account's active memberships as the gateway itself, outside any
   * organization. Any answer other than a valid page, including a 404 or a cursor that does not
   * advance, throws so that the caller leaves its fact for broker redelivery.
   */
  public async accountMemberships(
    userId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<RealtimeAccountMembershipPage> {
    signal?.throwIfAborted();
    const account = ListAccountMembershipsInternalParams.safeParse({ userId });
    const query = ListAccountMembershipsInternalQueryParams.safeParse({
      limit: accountMembershipsPageSize,
      ...(cursor === null ? {} : { cursor }),
    });
    if (!account.success || !query.success) throw new Error(membershipsUnavailable);
    const options: InternalRequestInit = {
      claims: { organizationId: null, actor: { type: 'system', id: 'realtime-gateway' } },
      signal,
    };
    const response = await readInternalJson(
      this.routes.listAccountMembershipsInternal(
        account.data.userId.toLowerCase(),
        query.data,
        options,
      ),
      membershipsUnavailable,
    );
    signal?.throwIfAborted();
    const page = ListAccountMembershipsInternalResponse.strict().safeParse(response?.data);
    if (!page.success || (cursor !== null && page.data.nextCursor === cursor)) {
      throw new Error(membershipsUnavailable);
    }
    return {
      items: page.data.items.map(({ organizationId, memberId }) => ({
        organizationId: organizationId.toLowerCase(),
        memberId: memberId.toLowerCase(),
      })),
      nextCursor: page.data.nextCursor,
    };
  }

  private async read(userId: string, organizationId: string) {
    const options: InternalRequestInit = {
      claims: { organizationId, actor: { type: 'user', id: userId }, scopes: [] },
      idempotent: false,
    };
    const response = await readInternalJson(
      this.routes.getSearchMembershipInternal(options),
      'Realtime membership verification is unavailable.',
    );
    if (response === null) return null;
    const membership = GetSearchMembershipInternalResponse.strict().parse(response.data);
    return { memberId: membership.memberId.toLowerCase(), role: membership.role };
  }
  // #endregion
}
