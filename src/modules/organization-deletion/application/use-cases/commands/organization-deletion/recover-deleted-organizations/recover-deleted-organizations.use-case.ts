import type { DeletedOrganizationReader } from '../../../../ports/outbound/organization/organization-deletion/deleted-organization-reader.port.js';
import type { OrganizationDeletionStore } from '../../../../ports/outbound/redis/organization-deletion/organization-deletion-store.port.js';
import type { RecordOrganizationDeletion } from '../record-organization-deletion/record-organization-deletion.use-case.js';

/**
 * Records the final deletions the gateway missed, one page of
 * `GET /internal/v1/deleted-organizations` at a time, as organization-service's
 * `listDeletedOrganizationsInternal` describes.
 *
 * The scan resumes from its stored cursor. On the last page (`nextCursor: null`) it keeps the
 * cursor that produced that page, so the next periodic scan reads that page again and any later
 * tombstone. Once a day the scan restarts from the first page, since a tombstone may sort behind
 * the saved cursor, and a saved cursor the export rejects restarts it at once. Recording a
 * tombstone twice changes nothing.
 */
export class RecoverDeletedOrganizations {
  // #region Constructor
  /** Binds the scan position, the export reader and the deletion recorder. */
  public constructor(
    private readonly store: Pick<
      OrganizationDeletionStore,
      'claimRecoveryScan' | 'saveRecoveryScan'
    >,
    private readonly reader: DeletedOrganizationReader,
    private readonly record: Pick<RecordOrganizationDeletion, 'execute'>,
  ) {}
  // #endregion

  // #region Methods
  /** Reads and records at most one page when the scan is due. */
  public async execute(input: {
    readonly leaseUntil: Date;
    readonly rescanAt: Date;
    readonly nextFullScanAt: Date;
    readonly signal?: AbortSignal;
  }): Promise<'idle' | 'continued' | 'caught-up' | 'restarted'> {
    const position = await this.store.claimRecoveryScan(input.leaseUntil, input.nextFullScanAt);
    if (position === null) return 'idle';
    const page = await this.reader.deletedOrganizations(position.cursor, input.signal);
    if (page === 'cursor-rejected') {
      // A saved cursor the export no longer accepts restarts the scan from the first page.
      await this.store.saveRecoveryScan(position.cursor, null, null);
      return 'restarted';
    }
    for (const organizationId of page.items) {
      input.signal?.throwIfAborted();
      await this.record.execute(organizationId, { kind: 'deleted', sequence: null }, input.signal);
    }
    const caughtUp = page.nextCursor === null;
    await this.store.saveRecoveryScan(
      position.cursor,
      page.nextCursor ?? position.cursor,
      caughtUp ? input.rescanAt : null,
    );
    return caughtUp ? 'caught-up' : 'continued';
  }
  // #endregion
}
