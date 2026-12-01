/** Browser-facing organization notice naming only the membership of the room's organization. */
export interface MemberStatusMessageNotice {
  // #region Properties
  /** UUID v5 derived from the organization and the fact, stable across redeliveries. */
  readonly id: string;
  readonly type: 'member.status-message-changed.v1';
  readonly at: string;
  readonly version: number;

  /** The account's membership in the room's organization, and nothing else. */
  readonly data: { readonly memberId: string };
  // #endregion
}
