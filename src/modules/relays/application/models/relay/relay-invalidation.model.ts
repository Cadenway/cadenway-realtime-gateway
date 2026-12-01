/** The minimal event data required to invalidate sockets and authorization proofs. */
export type RelayInvalidation =
  | {
      readonly kind: 'session-revoked' | 'session-switched';
      readonly sessionId: string;
      readonly version: number;
    }
  | {
      readonly kind: 'member-removed';
      readonly organizationId: string;
      readonly memberId: string;
      readonly version: number;
    }
  | {
      readonly kind: 'member-role';
      readonly organizationId: string;
      readonly memberId: string;
      readonly version: number;
      readonly role: 'owner' | 'admin' | 'member' | 'guest';
    }
  | {
      /** Several role changes of one fact, fenced in the given order before any socket closes. */
      readonly kind: 'member-roles';
      readonly organizationId: string;
      readonly memberships: readonly {
        readonly memberId: string;
        readonly version: number;
        readonly role: 'owner' | 'admin' | 'member' | 'guest';
      }[];
    }
  | {
      readonly kind: 'visibility';
      readonly organizationId: string;
      readonly resource: 'space' | 'list' | 'task';
      readonly resourceId: string;
      readonly factId: string;
    }
  | {
      readonly kind: 'task-room';
      readonly organizationId: string;
      readonly taskKey: string;
      readonly action: 'trash' | 'purge';
    };
