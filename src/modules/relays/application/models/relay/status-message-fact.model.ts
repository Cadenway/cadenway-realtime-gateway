/** Validated Identity data required to relay one change of an account's status message. */
export interface StatusMessageFact {
  // #region Properties
  /** Original event identity and time, preserved in the browser envelopes. */
  readonly id: string;
  readonly occurredAt: string;

  /** Version of the account's status message after the change, forwarded unchanged. */
  readonly version: number;

  /** Account whose status message changed; it belongs to no organization. */
  readonly userId: string;
  // #endregion
}
