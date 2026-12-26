/**
 * The one home for what a Workspace ID (Tenant.slug) may look like and which words are kept back. Test-name
 * patterns have their own one home (`tenant-class.util.ts`). Each older door keeps exactly the list it had, so
 * nothing it accepted before is refused now; a rename, the newest door, takes both lists together.
 */
export const WORKSPACE_ID_SHAPE = /^[a-z0-9][a-z0-9-]{2,29}$/;

/** Public sign-up. */
export const SIGNUP_RESERVED_IDS: ReadonlySet<string> = new Set([
  "api",
  "www",
  "admin",
  "app",
  "static",
  "assets",
  "mail",
  "support",
  "platform",
  "login",
  "signup",
  "register",
  "billing",
  "dashboard",
]);

/** Back-office create. */
export const BACKOFFICE_RESERVED_IDS: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "app",
  "www",
  "platform",
  "auth",
  "health",
  "static",
]);

export const ALL_RESERVED_IDS: ReadonlySet<string> = new Set([
  ...SIGNUP_RESERVED_IDS,
  ...BACKOFFICE_RESERVED_IDS,
]);
