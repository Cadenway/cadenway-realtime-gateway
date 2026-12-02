import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { Logger } from '@nestjs/common';

import type { ErasePendingOrganizations } from '../../../../application/use-cases/commands/organization-deletion/erase-pending-organizations/erase-pending-organizations.use-case.js';
import type { RecoverDeletedOrganizations } from '../../../../application/use-cases/commands/organization-deletion/recover-deleted-organizations/recover-deleted-organizations.use-case.js';

/** Lease of one recovery page; a failed read retries after it. */
const leaseMs = 120_000;

/** Interval between two scans of the export once caught up. */
const rescanMs = 600_000;

/** Interval between two full rescans of the export from its first page. */
const fullRescanMs = 86_400_000;

/** Interval between two passes while nothing is due. */
const idleMs = 5_000;

/**
 * Recovers missed deletions from the export and retries incomplete erasures, one bounded pass at
 * a time. It starts after the deletion durables subscribed, as `listDeletedOrganizationsInternal`
 * asks of a consumer.
 */
export class OrganizationDeletionWorkerHandler
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  // #region Properties
  /** Cancellation shared by the passes of this replica. */
  private readonly shutdown = new AbortController();

  /** Structured worker log without upstream bodies. */
  private readonly logger = new Logger(OrganizationDeletionWorkerHandler.name);

  /** Next pass, if scheduled. */
  private timer: NodeJS.Timeout | undefined;

  /** Pending pass to await before shutdown. */
  private inFlight: Promise<void> | undefined;
  // #endregion

  // #region Constructor
  /** Binds the recovery and the erasure retry; disabled until the deletion is enabled. */
  public constructor(
    private readonly recover: Pick<RecoverDeletedOrganizations, 'execute'>,
    private readonly erasePending: Pick<ErasePendingOrganizations, 'execute'>,
    private readonly enabled = false,
  ) {}
  // #endregion

  // #region Methods
  /** Begins the periodic passes. */
  public onApplicationBootstrap(): void {
    if (this.enabled) this.schedule(100);
  }

  /** Stops new passes and cancels the current one. */
  public async beforeApplicationShutdown(): Promise<void> {
    this.shutdown.abort();
    if (this.timer !== undefined) clearTimeout(this.timer);
    await this.inFlight;
  }

  private schedule(delay: number): void {
    if (this.shutdown.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.run();
    }, delay);
    this.timer.unref();
  }

  private async run(): Promise<void> {
    let delay = idleMs;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(60_000)]);
    // Unfinished erasures resume from their tombstones before, and whatever happens to, the
    // export read.
    try {
      if ((await this.erasePending.execute(signal)) !== 'idle') delay = 25;
    } catch (error: unknown) {
      this.warn('Realtime organization erasure failed', error);
    }
    try {
      const now = Date.now();
      const recovery = await this.recover.execute({
        leaseUntil: new Date(now + leaseMs),
        rescanAt: new Date(now + rescanMs),
        nextFullScanAt: new Date(now + fullRescanMs),
        signal,
      });
      if (recovery === 'continued' || recovery === 'restarted') delay = 25;
    } catch (error: unknown) {
      this.warn('Realtime deletion recovery failed', error);
    } finally {
      this.schedule(delay);
    }
  }

  private warn(msg: string, error: unknown): void {
    if (this.shutdown.signal.aborted) return;
    this.logger.warn({ msg, errorClass: error instanceof Error ? error.name : 'UnknownError' });
  }
  // #endregion
}
