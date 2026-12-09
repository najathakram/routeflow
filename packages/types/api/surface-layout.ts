// ─── Saved screen layouts, the wire shapes (W-1497 PR-A) ─────────────────────────────────────────────────
//
// What GET /layouts/dashboard returns and PUT /layouts/dashboard/me takes. The API hands back the saved rows RAW (with
// the row's `version` and `updatedAt`); the web resolves them with `resolveLayoutDoc` (./dashboard-layout), so the
// merge rule lives in one place. The error codes (LAYOUT_NO_TENANT, LAYOUT_ROLE_NOT_ALLOWED, LAYOUT_VERSION_CONFLICT)
// are in API_ERROR_CODES (./error-codes). Nothing here is a permission.

import type { LayoutSource } from "./surface-layout-chain";

/** One saved row as the client sees it. `doc` is whatever was stored (never trusted); `{ reset: true }` is a reset. */
export interface SurfaceLayoutRowView {
  scopeId: string;
  doc: unknown;
  /** The compare-and-set token: send it back as `expectedVersion` on the next save (0 = no row yet). */
  version: number;
  updatedAt: string;
  /** Set when a RouteFlow support person made the last change under impersonation (an ISO time), else null. */
  changedBySupportAt: string | null;
}

/** GET /layouts/dashboard: the person's own row and their role's row, raw, and which one wins. */
export interface SurfaceLayoutGetResponse {
  surface: "DASHBOARD";
  source: LayoutSource;
  /** The role slot the person resolves to: a StaffRole id, else `builtin:<ROLE>` (feeds `defaultLayoutFor`). */
  roleScopeId: string;
  user: SurfaceLayoutRowView | null;
  role: SurfaceLayoutRowView | null;
}

/** GET /layouts/dashboard/roles/:roleScopeId (W-1497 PR-D): a role's saved default, and how many people keep their own. */
export interface SurfaceLayoutRoleResponse {
  roleScopeId: string;
  role: SurfaceLayoutRowView | null;
  personalCount: number;
}

/** PUT /layouts/dashboard/me. `doc: null` resets (the row stays, holding a tombstone). */
export interface SurfaceLayoutSaveBody {
  doc: Record<string, unknown> | null;
  expectedVersion: number;
}

/** What a reset stores: the row is kept (versions stay monotonic) and the resolver reads it as "use the default". */
export const SURFACE_LAYOUT_RESET_DOC = { reset: true } as const;
