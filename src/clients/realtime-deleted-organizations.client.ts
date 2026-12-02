import {
  ListDeletedOrganizationsInternalQueryParams,
  ListDeletedOrganizationsInternalResponse,
} from '@cadenway/contracts/validators/internal/organization-service';
import { ProblemException } from '@cadenway/nest-common';
import type { InternalHttpClient, InternalRequestInit } from '@cadenway/nest-common';

import { bindInternalFetch, readInternalJson } from '../infrastructure/http/internal-json.js';
import { getOrganizationServiceInternalRoutes } from './generated/organization-service.js';

const deletedOrganizationsUnavailable = 'Organization deleted organizations are unavailable.';
const deletedOrganizationsPageSize = 100;

/** One page of the organizations deleted for good, in their deletion order. */
export interface RealtimeDeletedOrganizationPage {
  // #region Properties
  /** Identifiers of the deleted organizations, in canonical lower case. */
  readonly items: readonly string[];

  /** Opaque cursor of the next page, or null on the last page. */
  readonly nextCursor: string | null;
  // #endregion
}

/** Reads Organization's tombstones to recover deletions the gateway missed. */
export class RealtimeDeletedOrganizationsClient {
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
  /**
   * Reads one page of `GET /internal/v1/deleted-organizations` as the system actor
   * `realtime-gateway`, outside any organization. Any answer other than a valid page, including a
   * 404 or a cursor that does not advance, throws so that the caller retries later, except a
   * `400 request.invalid` to a given cursor, answered `cursor-rejected` so that the caller restarts
   * from the first page.
   */
  public async deletedOrganizations(
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<RealtimeDeletedOrganizationPage | 'cursor-rejected'> {
    signal?.throwIfAborted();
    const query = ListDeletedOrganizationsInternalQueryParams.safeParse({
      limit: deletedOrganizationsPageSize,
      ...(cursor === null ? {} : { cursor }),
    });
    if (!query.success) throw new Error(deletedOrganizationsUnavailable);
    const options: InternalRequestInit = {
      claims: { organizationId: null, actor: { type: 'system', id: 'realtime-gateway' } },
      signal,
    };
    // Set by the rejection handler, which TypeScript's flow analysis does not follow.
    const cursorCheck = { rejected: false };
    const request = this.routes
      .listDeletedOrganizationsInternal(query.data, options)
      .catch((error: unknown) => {
        cursorCheck.rejected =
          cursor !== null &&
          error instanceof ProblemException &&
          error.getStatus() === 400 &&
          error.problem.code === 'request.invalid';
        throw error;
      });
    let response: Awaited<ReturnType<typeof readInternalJson>>;
    try {
      response = await readInternalJson(request, deletedOrganizationsUnavailable);
    } catch (error: unknown) {
      if (cursorCheck.rejected) return 'cursor-rejected';
      throw error;
    }
    signal?.throwIfAborted();
    const page = ListDeletedOrganizationsInternalResponse.safeParse(response?.data);
    if (
      !page.success ||
      page.data.items.length > deletedOrganizationsPageSize ||
      (page.data.nextCursor !== null &&
        (page.data.nextCursor === cursor || page.data.items.length === 0))
    ) {
      throw new Error(deletedOrganizationsUnavailable);
    }
    return {
      items: page.data.items.map(({ organizationId }) => organizationId.toLowerCase()),
      nextCursor: page.data.nextCursor,
    };
  }
  // #endregion
}
