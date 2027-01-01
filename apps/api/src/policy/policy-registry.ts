/**
 * SA-138 phase 1 — the per-tenant POLICY registry.
 *
 * A POLICY is the tenant saying how ITS OWN operation runs; an ENTITLEMENT (feature-registry.ts,
 * plan-catalog.constants.ts) is the platform saying what the tenant MAY USE. The two never meet:
 * no key here starts with `flag.` or matches a FEATURE_REGISTRY key, no `*.guard.ts` imports
 * PolicyService, and no entry is a boolean whose false value removes a capability — an enum value
 * like `disabled` names a BEHAVIOUR of a capability the tenant already has. `policy-registry.spec.ts`
 * pins all three (P2a–P2c).
 *
 * The failure rule is one rule, not per key: a failed or invalid read resolves to `default`, and
 * every `default` IS today's behaviour. That is why an entry carries no `failMode` field.
 *
 * Call-site convention (P1a/P1b scan for it): inject PolicyService as `policies` (or `policy` /
 * `policyService`) and pass the key as a string literal, the second argument of `resolve`.
 *
 * `schema` validates stored JSON at read AND write. It is a zod v4 schema so `GET /policies` can
 * hand the admin UI a JSON-schema of it (`z.toJSONSchema`).
 */
import { isWholeCents, STATEMENT_GROUPINGS } from "@routeflow/pricing";
import { z, type ZodType } from "zod/v4";
import type { OperatorPermissionGroup, PolicyScopeType } from "@prisma/client";
import type { SettingEditableBy } from "@routeflow/types";

export type { PolicyScopeType };

export type PolicyArea = "orders" | "credit" | "invoicing" | "notifications" | "pricing";
export type PolicyKind = "enum" | "money" | "set";

export interface PolicyEntry<T = unknown> {
  /** `<area>.<name>` — the area prefix must equal `area`. */
  key: string;
  area: PolicyArea;
  kind: PolicyKind;
  /** Validates stored JSON at read AND write. */
  schema: ZodType<T>;
  /** Today's behaviour, always — also the value every failed/invalid read resolves to. */
  default: T;
  /** Which scope layers may hold a value for this key. */
  scopes: readonly PolicyScopeType[];
  /**
   * Operator access (SA-976 §8, spec-operator-permissions §4.3): the permission group an OPERATOR needs to read the key's
   * history or change it (PR6), or "ADMIN" when only the account admin may. REQUIRED on every key.
   */
  group: OperatorPermissionGroup | "ADMIN";
  /**
   * Who can change it (W-1962 Q1). "tenant" = the customer, and us; "platform" = only we change it. Required on every key;
   * pinned equal to the shared settings row by setting-editable-by.parity.spec.ts. Every key is "tenant" today (the guard).
   */
  editableBy: SettingEditableBy;
  /** Rendered by the admin UI. */
  description: string;
  /** YYYY-MM-DD the entry was added. */
  added: string;
  /**
   * Phase 1 only: the key has no production call site yet (P1b waived). Shrink-only — each pilot
   * PR removes its key's flag and `POLICY_PILOT_PENDING_ALLOWLIST` entry together (P3).
   */
  pilotPending?: true;
  /**
   * `false` keeps the key out of `TenantFeaturesResponse.modes`, which every tenant-bearing token
   * (buyer, driver) can read. Set it on any policy that is the tenant's INTERNAL business rule
   * rather than something a client renders — the office still reads it through `GET /policies`.
   */
  clientVisible?: false;
}

function entry<T>(e: PolicyEntry<T>): PolicyEntry<T> {
  return e;
}

/** W-2207: how cost figures beside a product or sale line show on screen. Display only, never access control (maySeeCost is). */
export const COST_DISPLAY_VALUES = ["standard", "off", "hidden", "shown"] as const;
export type CostDisplay = (typeof COST_DISPLAY_VALUES)[number];

export const AT_DOOR_EDIT_MODES = ["amend", "replace", "disabled"] as const;
export type AtDoorEditMode = (typeof AT_DOOR_EDIT_MODES)[number];

export const PRICE_DISCLOSURE_FACTS = ["originalPrice", "discount", "msrp"] as const;
export type PriceDisclosureFact = (typeof PRICE_DISCLOSURE_FACTS)[number];

/** SA-1063: off = never, dark = record WOULD_SEND only (today), on = send. Env STAFF_ORDER_EMAIL is the ceiling. */
export const STAFF_ORDER_EMAIL_POLICY_MODES = ["off", "dark", "on"] as const;
export type StaffOrderEmailPolicyMode = (typeof STAFF_ORDER_EMAIL_POLICY_MODES)[number];

/**
 * W-1474 R3: the staff-selectable payment methods, in display order. A literal copy of packages/types
 * payment-method-copy.ts `SELECTABLE_PAYMENT_METHODS` (the API cannot import it at runtime), pinned equal by
 * invoices/payment-method-rules.parity.spec.ts.
 */
export const STAFF_PAYMENT_METHODS = [
  "CASH",
  "CHECK",
  "ZELLE",
  "ACH",
  "CREDIT_CARD",
  "OTHER",
] as const;
export type StaffPaymentMethod = (typeof STAFF_PAYMENT_METHODS)[number];
/** The method a business can never switch off. */
export const ALWAYS_ON_PAYMENT_METHOD = "OTHER" satisfies StaffPaymentMethod;
/** `invoicing.defaultPaymentMethod` values: a method, or "none" (each form opens as it does today). */
export const DEFAULT_PAYMENT_METHOD_VALUES = [...STAFF_PAYMENT_METHODS, "none"] as const;
export type DefaultPaymentMethod = (typeof DEFAULT_PAYMENT_METHOD_VALUES)[number];
/** IF-2c: who may edit an issued invoice. "admins" = a tenant admin only (today); "admins-and-finance" adds Finance operators. */
export const ISSUED_EDIT_BY_VALUES = ["admins", "admins-and-finance"] as const;
export type IssuedEditBy = (typeof ISSUED_EDIT_BY_VALUES)[number];

/** W-1490: the sizes of the daily Follow up batch a business may choose; `invoicing.followUpDailyBatch` defaults to 10. */
export const FOLLOW_UP_DAILY_BATCH_VALUES = [5, 10, 20, 50] as const;
export type FollowUpDailyBatch = (typeof FOLLOW_UP_DAILY_BATCH_VALUES)[number];

/** W-1489: when the daily "invoices due" digest lists an invoice (preset of day offsets, see invoices/due-alert-rules.ts). */
export const DUE_ALERT_OFFSET_VALUES = ["off", "due-day", "standard"] as const;
export type DueAlertOffsets = (typeof DUE_ALERT_OFFSET_VALUES)[number];

/** W-1475: how a business groups the invoices on its customer statements; pricing's list, pinned to the shared one by its spec. */
export const STATEMENT_GROUPING_MODES = STATEMENT_GROUPINGS;
export type StatementGroupingMode = (typeof STATEMENT_GROUPING_MODES)[number];

/**
 * W-1963: how a business's credit limit is applied. A literal copy of packages/types `CREDIT_LIMIT_MODE_VALUES` (the API
 * cannot import it at runtime), pinned equal by policy-registry.spec.ts. Nothing stored (null) is "unset" = exactly today.
 */
export const CREDIT_LIMIT_MODE_VALUES = ["off", "watch", "block"] as const;
export type CreditLimitMode = (typeof CREDIT_LIMIT_MODE_VALUES)[number];
/**
 * The modes `PUT /policies/credit.limitMode` may store. `block` joins in W-1963 C4's last commit, once every unjudged path is
 * closed; until then a write of it answers 409 CREDIT_BLOCK_NOT_READY (PolicyService.set).
 */
export const CREDIT_LIMIT_MODE_WRITABLE: readonly CreditLimitMode[] = ["off", "watch"];

export const BUYER_OVERSELL_MODES = ["off", "backorder"] as const;
export type BuyerOversellMode = (typeof BUYER_OVERSELL_MODES)[number];

/** What a buyer is shown about a backordered line: "show" = the tag + "ships when restocked", "hide" = looks in stock. */
export const BUYER_BACKORDER_VISIBILITY_MODES = ["show", "hide"] as const;
export type BuyerBackorderVisibility = (typeof BUYER_BACKORDER_VISIBILITY_MODES)[number];

/** IF-6a: which orders a packing slip prints for. An enum, so no boolean `false` removes a capability. */
export const PACKING_SLIP_PATH_MODES = ["ship_only", "all_paths"] as const;
export type PackingSlipPathMode = (typeof PACKING_SLIP_PATH_MODES)[number];

/** W-3737: does a packing slip print the order's notes. */
export const PACKING_SLIP_NOTES_MODES = ["hide", "show"] as const;
export type PackingSlipNotesMode = (typeof PACKING_SLIP_NOTES_MODES)[number];

export const POLICY_REGISTRY = [
  entry<AtDoorEditMode>({
    key: "orders.driverAtDoorEdit",
    group: "DISPATCH",
    editableBy: "tenant",
    area: "orders",
    kind: "enum",
    schema: z.enum(AT_DOOR_EDIT_MODES),
    default: "amend",
    scopes: ["TENANT", "CUSTOMER"],
    description:
      "How a driver's at-the-door change to an order is applied: 'amend' adds the change to the " +
      "held quantity (today), 'replace' sets the quantity actually taken, 'disabled' leaves " +
      "at-door edits to the office.",
    added: "2026-09-24",
    pilotPending: true,
  }),
  entry<number | null>({
    key: "credit.approvalThreshold",
    // SA-976 §8 (SA-726 M4): the credit-risk band stays account-admin only; supersedes spec Q5.
    group: "ADMIN",
    editableBy: "tenant",
    area: "credit",
    kind: "money",
    // Cents-precision, non-negative, finite. `null` = no approval band (today's hard block).
    schema: z
      .number()
      .finite()
      .nonnegative()
      // isWholeCents (SA-1048), not a hand cents round: 0.29 * 100 is 28.999999999999996 in IEEE-754.
      .refine((n) => isWholeCents(n), {
        message: "must be whole cents",
      })
      .nullable(),
    default: null,
    scopes: ["TENANT", "CUSTOMER"],
    // The seller's credit-risk band: a buyer must never learn how far over its limit it can go.
    clientVisible: false,
    description:
      "How far over a customer's credit limit an office order may go and still be accepted as " +
      "awaiting credit approval. Empty = no band: every order over the limit is blocked (today).",
    added: "2026-09-24",
    pilotPending: true,
  }),
  entry<CreditLimitMode | null>({
    key: "credit.limitMode",
    group: "ADMIN",
    editableBy: "platform",
    area: "credit",
    kind: "enum",
    // null = unset = today (an over-limit edit is refused, a new order is not judged); never "off".
    schema: z.enum(CREDIT_LIMIT_MODE_VALUES).nullable(),
    default: null,
    scopes: ["TENANT"],
    // The seller's credit-risk rule: figures to office staff only, so no buyer or driver client renders it.
    clientVisible: false,
    description:
      "How this business's customer credit limits are applied: 'off' = never judged; 'watch' = a new order over the " +
      "limit is saved and noted; 'block' = a new order over the limit is refused. Empty = today: an over-limit edit is " +
      "refused and a new order is not checked.",
    added: "2026-12-12",
  }),
  entry<PriceDisclosureFact[]>({
    key: "invoicing.priceDisclosure",
    group: "FINANCE",
    editableBy: "tenant",
    area: "invoicing",
    kind: "set",
    schema: z
      .array(z.enum(PRICE_DISCLOSURE_FACTS))
      .refine((a) => new Set(a).size === a.length, { message: "duplicate entries" }),
    default: [...PRICE_DISCLOSURE_FACTS],
    scopes: ["TENANT", "CUSTOMER"],
    description:
      "Which price facts a buyer sees on the buyer portal, invoice PDFs and invoice emails: the " +
      "original (pre-discount) price, the discount, and the MSRP. All three are shown today.",
    added: "2026-09-24",
    pilotPending: true,
  }),
  entry<BuyerOversellMode>({
    key: "orders.buyerOversell",
    group: "ORDERS",
    editableBy: "tenant",
    area: "orders",
    kind: "enum",
    schema: z.enum(BUYER_OVERSELL_MODES),
    default: "off",
    scopes: ["TENANT", "CUSTOMER"],
    // The seller's stock-handling rule, not something a buyer client renders.
    clientVisible: false,
    description:
      "Whether a buyer may order more than is on hand: 'off' = no, the order is refused with a " +
      "readable stock error (today); 'backorder' = yes, the line is marked backorder and stock " +
      "may go below zero. Staff may always oversell; the standing-order cron is unchanged.",
    added: "2026-09-30",
  }),
  entry<BuyerBackorderVisibility>({
    key: "orders.buyerBackorderVisibility",
    group: "ORDERS",
    editableBy: "tenant",
    area: "orders",
    kind: "enum",
    schema: z.enum(BUYER_BACKORDER_VISIBILITY_MODES),
    default: "show",
    // The seller's choice for the whole business; a customer cannot be pinned to a different one.
    scopes: ["TENANT"],
    // Resolved server-side; a buyer client only ever sees the result (stock status, a derived tag).
    clientVisible: false,
    description:
      "What a buyer can see about backordered items (only where that buyer may order out-of-stock " +
      "items): 'show' = the item says it ships when restocked and the order line carries a tag; " +
      "'hide' = the item looks in stock and nothing about backorders reaches a buyer. Staff always " +
      "see the real stock and the tag.",
    added: "2026-10-07",
  }),
  entry<PackingSlipPathMode>({
    key: "orders.packingSlipAllPaths",
    group: "ORDERS",
    editableBy: "tenant",
    area: "orders",
    kind: "enum",
    schema: z.enum(PACKING_SLIP_PATH_MODES),
    // Owner ruling 2026-12-07 (I-213): every order gets a slip unless the admin narrows it.
    default: "all_paths",
    scopes: ["TENANT"],
    // Read by the packing-slip service; Settings reads it from GET /policies (staff-only, which
    // does not filter on this flag), so no client-facing surface renders it.
    clientVisible: false,
    description:
      "Which orders get a packing slip: 'all_paths' = every order (route, pickup and carrier); " +
      "'ship_only' = carrier (SHIP) orders only. A slip never changes the order, stock or any payment.",
    added: "2026-12-02",
  }),
  entry<PackingSlipNotesMode>({
    key: "orders.packingSlipNotes",
    group: "ORDERS",
    editableBy: "tenant",
    area: "orders",
    kind: "enum",
    schema: z.enum(PACKING_SLIP_NOTES_MODES),
    default: "hide",
    scopes: ["TENANT"],
    clientVisible: false,
    description:
      "Whether a packing slip prints the order's notes above its lines, where the customer sees them: " +
      "'hide' = no (today); 'show' = yes, as typed, without RouteFlow's own status lines.",
    added: "2026-12-30",
  }),
  entry<StaffPaymentMethod[]>({
    key: "invoicing.paymentMethods",
    group: "FINANCE",
    editableBy: "tenant",
    area: "invoicing",
    kind: "set",
    schema: z
      .array(z.enum(STAFF_PAYMENT_METHODS))
      .min(1, { message: "at least one method" })
      .refine((a) => new Set(a).size === a.length, { message: "duplicate entries" })
      .refine((a) => a.includes(ALWAYS_ON_PAYMENT_METHOD), { message: "Other is always on" }),
    default: [...STAFF_PAYMENT_METHODS],
    scopes: ["TENANT"],
    description:
      "Which payment methods staff payment forms offer. A switched-off method is hidden on forms; " +
      "the server still accepts it. Other is always on. All six are offered today.",
    added: "2026-12-02",
  }),
  entry<DefaultPaymentMethod>({
    key: "invoicing.defaultPaymentMethod",
    group: "FINANCE",
    editableBy: "tenant",
    area: "invoicing",
    kind: "enum",
    schema: z.enum(DEFAULT_PAYMENT_METHOD_VALUES),
    default: "none",
    scopes: ["TENANT"],
    description:
      "The method staff payment forms open with. 'none' = each form opens as it does today. A " +
      "default that is switched off in invoicing.paymentMethods is ignored.",
    added: "2026-12-02",
  }),
  entry<StaffOrderEmailPolicyMode>({
    key: "notifications.staffOrderEmail",
    // SA-1063 item 13 / R15 (A-2): the office email switch stays account-admin only.
    group: "ADMIN",
    editableBy: "tenant",
    area: "notifications",
    kind: "enum",
    schema: z.enum(STAFF_ORDER_EMAIL_POLICY_MODES),
    default: "dark",
    scopes: ["TENANT"],
    // The office's own switch; a buyer client never renders it.
    clientVisible: false,
    description:
      "Whether the office is emailed when a customer places, edits or cancels an order: 'off' = " +
      "never, 'dark' = only record that an email would have been sent (today), 'on' = send it. " +
      "The platform setting STAFF_ORDER_EMAIL is the ceiling: nothing is sent until it is on too.",
    added: "2026-10-31",
  }),
  entry<IssuedEditBy>({
    key: "invoicing.issuedEditBy",
    // IF-2c: only the account admin changes who may edit an issued invoice.
    group: "ADMIN",
    editableBy: "tenant",
    area: "invoicing",
    kind: "enum",
    schema: z.enum(ISSUED_EDIT_BY_VALUES),
    default: "admins",
    scopes: ["TENANT"],
    // The office's own rule; a buyer or driver client never renders it.
    clientVisible: false,
    description:
      "Who may edit an invoice that was already sent: 'admins' = account admins only (today); " +
      "'admins-and-finance' = account admins and staff who hold the Finance permission group.",
    added: "2026-12-02",
  }),
  entry<FollowUpDailyBatch>({
    key: "invoicing.followUpDailyBatch",
    // W-1490: the day's Follow up list is one business-wide size, so every staff member works the same list.
    group: "FINANCE",
    editableBy: "tenant",
    area: "invoicing",
    kind: "enum",
    schema: z.union([z.literal(5), z.literal(10), z.literal(20), z.literal(50)]),
    default: 10,
    scopes: ["TENANT"],
    // The office's own rule; a buyer or driver client never renders it.
    clientVisible: false,
    description:
      "How many overdue invoices the Follow up list shows each day: 5, 10, 20 or 50. Every staff " +
      "member sees the same day's list.",
    added: "2026-12-05",
  }),
  entry<DueAlertOffsets>({
    key: "invoicing.dueAlertOffsets",
    // W-1489: one business-wide cadence for the staff digest of invoices coming due and overdue.
    group: "FINANCE",
    editableBy: "tenant",
    area: "invoicing",
    kind: "enum",
    schema: z.enum(DUE_ALERT_OFFSET_VALUES),
    default: "off",
    scopes: ["TENANT"],
    // The office's own rule; a buyer or driver client never renders it.
    clientVisible: false,
    description:
      "When staff get the daily email of invoices that are coming due or late: 'off' = never (today); " +
      "'due-day' = on the due day; 'standard' = 3 days before, on the due day, then 1 and 7 days after.",
    added: "2026-12-06",
  }),
  entry<StatementGroupingMode>({
    key: "invoicing.statementGrouping",
    // W-1475: one business-wide choice, so every statement a business sends reads the same way.
    group: "FINANCE",
    editableBy: "tenant",
    area: "invoicing",
    kind: "enum",
    schema: z.enum(STATEMENT_GROUPING_MODES),
    default: "status",
    scopes: ["TENANT"],
    // The office's own rule; the statement route carries the result, a client never renders the policy.
    clientVisible: false,
    description:
      "How customer statements group invoices: 'status' = Unpaid, Partly paid, Paid (today); " +
      "'aging' = by days late, with delivered-not-yet-invoiced orders apart.",
    added: "2026-12-06",
  }),
  entry<CostDisplay>({
    key: "pricing.costDisplay",
    // W-2207: screen privacy for cost figures, one business-wide choice. maySeeCost stays the only access control.
    group: "ADMIN",
    editableBy: "tenant",
    area: "pricing",
    kind: "enum",
    schema: z.enum(COST_DISPLAY_VALUES),
    // W-3689: "nothing chosen" is its own value, so a page can tell it from a business that chose. The older API
    // answered "visible" for that, so "shown" is a new word: a page never takes the old answer for a choice.
    default: "standard",
    scopes: ["TENANT"],
    description:
      "How pages with cost figures start: 'standard' = nothing chosen (New sale, invoice edit and orders hidden, other pages shown); " +
      "'shown' = shown; 'hidden' = behind an eye the person taps; 'off' = not shown on those screens. " +
      "This hides cost from people looking at the screen; it does not change who may see cost.",
    added: "2026-12-15",
  }),
] as const;

/**
 * P3: the ONLY keys that may carry `pilotPending`. Shrink-only — a pilot PR deletes its key here
 * in the same diff that removes the flag and adds the first call site. Never add to this list.
 */
export const POLICY_PILOT_PENDING_ALLOWLIST: readonly string[] = [
  "orders.driverAtDoorEdit",
  "credit.approvalThreshold",
  "invoicing.priceDisclosure",
];

export type PolicyKey = (typeof POLICY_REGISTRY)[number]["key"];

/** The value type a registry key resolves to. */
export type PolicyValueOf<K extends PolicyKey> =
  Extract<(typeof POLICY_REGISTRY)[number], { key: K }> extends PolicyEntry<infer T> ? T : never;

const BY_KEY: ReadonlyMap<string, PolicyEntry<unknown>> = new Map(
  (POLICY_REGISTRY as readonly PolicyEntry<unknown>[]).map((e) => [e.key, e]),
);

export function policyEntry(key: string): PolicyEntry<unknown> | undefined {
  return BY_KEY.get(key);
}

export function isPolicyKey(key: string): key is PolicyKey {
  return BY_KEY.has(key);
}

/** The JSON-schema of an entry's value, for the admin UI (`GET /policies`). */
export function policyJsonSchema(e: PolicyEntry<unknown>): Record<string, unknown> {
  return z.toJSONSchema(e.schema, { unrepresentable: "any" }) as Record<string, unknown>;
}
