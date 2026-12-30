// Auth types shared by the session module, guards, route handlers, and the
// client sign-in UI. Types only (erased at build) so this is safe to import from
// any runtime; it deliberately does NOT `import "server-only"`.

import type { UserRole } from "@bcc/scheduler/products/types";

// Re-export the canonical role union so auth callers don't reach into the
// repository layer for it.
export type { UserRole };

/**
 * The authenticated + authorized caller, as returned by `getSessionUser()`.
 * `role` is resolved from the canonical permission store (`app_users.role` in the
 * real path; the dev-bypass stub in local dev). `email` is display/contact only.
 *
 * `name` (P11.3) is optional and non-breaking: it is populated from
 * `app_users.name` on the real path, and is simply absent on the dev-bypass
 * path (which returns before any `app_users` row lookup and has no row to
 * read a name from). Consumers (e.g. the account-menu monogram) already treat
 * a missing/null `name` as "fall back to email".
 */
export interface SessionUser {
  uid: string;
  role: UserRole;
  email: string | null;
  name?: string | null;
}

/**
 * The identity carried by a verified session cookie, BEFORE role resolution.
 *
 * - Real Firebase path: `{ uid, email }` come from the verified session cookie;
 *   `role` is `undefined` (the DB is the source of truth — see spec §3).
 * - Dev-bypass path: `role` is present because the stub cookie encodes the role
 *   the developer picked at login.
 */
export interface SessionIdentity {
  uid: string;
  email: string | null;
  /**
   * Whether Firebase reports the token's email as verified. Gates invite binding
   * (P6.6): an unverified email must NOT bind a pending invite (prevents invite
   * takeover). The dev-bypass stub treats itself as verified.
   */
  email_verified: boolean;
  role?: UserRole;
}
