// ─── Per-tenant POLICY layer (SA-138 phase 1) ──────────────────────────────────
//
// Request/response shapes for `/policies` (apps/api/src/policy/policy.controller.ts). The
// registry itself lives server-side in apps/api/src/policy/policy-registry.ts; clients render
// from `GET /policies`, never from a hand-copied key list.

import type { PolicyScopeTypeValue } from "./enums";
import type { SettingEditableBy } from "./settings-registry";

export type PolicyKindValue = "enum" | "money" | "set";

/**
 * W-1963: how a business's credit limit is applied (`credit.limitMode`). An app enum, not a Prisma enum. Nothing stored (null)
 * is "unset" and means exactly today; it is never "off". The API keeps a literal copy (it cannot import this at runtime),
 * pinned equal by policy-registry.spec.ts.
 */
export const CREDIT_LIMIT_MODE_VALUES = ["off", "watch", "block"] as const;
export type CreditLimitMode = (typeof CREDIT_LIMIT_MODE_VALUES)[number];

/**
 * W-1963 C2: the `credit` block a saved write answers with under Watch when it took the customer over their limit. One
 * definition for the API and every client; shown to office staff only, so a client that does not get it shows nothing.
 */
export interface CreditWatchBlock {
  state: "over";
  limit: number;
  counted: number;
}

/** A policy value as stored/served: an enum string, a money number (or null), or a set array. */
export type PolicyJsonValue = string | number | null | string[];

/** One stored `PolicyValue` row (active or superseded). Dates are ISO strings on the wire. */
export interface PolicyValueRow {
  id: string;
  key: string;
  scopeType: PolicyScopeTypeValue;
  scopeId: string | null;
  value: PolicyJsonValue;
  reason: string;
  setById: string | null;
  setByName: string | null;
  createdAt: string;
  supersededAt: string | null;
  supersededById: string | null;
}

/** One registry entry plus its tenant's active rows — `GET /policies` element. */
export interface PolicyDescriptor {
  key: string;
  area: string;
  kind: PolicyKindValue;
  /** JSON-schema of the value (the admin UI maps `kind` → control and validates with this). */
  schema: Record<string, unknown>;
  default: PolicyJsonValue;
  scopes: PolicyScopeTypeValue[];
  description: string;
  added: string;
  pilotPending: boolean;
  /** W-1962: "tenant" = the customer (and us) can change it; "platform" = only we change it. Clients prefer this over a built-in list. */
  editableBy: SettingEditableBy;
  /** Active (non-superseded) rows for this tenant, one per scope target at most. */
  active: PolicyValueRow[];
}

export interface PoliciesResponse {
  policies: PolicyDescriptor[];
}

/** `PUT /policies/:key` body. `scopeId` is required for CATEGORY/CUSTOMER, forbidden for TENANT. */
export interface SetPolicyRequest {
  scopeType: PolicyScopeTypeValue;
  scopeId?: string | null;
  value: PolicyJsonValue;
  reason: string;
}

/** `DELETE /policies/:key?scopeType=&scopeId=` body. */
export interface ClearPolicyRequest {
  reason: string;
}

/** `PUT` / `DELETE` response: the row written (set) or the row superseded (clear). */
export interface PolicyWriteResponse {
  row: PolicyValueRow;
}

/** `GET /policies/:key/history`: superseded rows, newest first. */
export interface PolicyHistoryResponse {
  key: string;
  history: PolicyValueRow[];
}
