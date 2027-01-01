import { parseProductLines } from "@routeflow/pricing";
import { writeAuditEvent, type AuditTx } from "../audit/audit-event";
import type { AuditActor } from "../audit/request-actor";
import {
  ACCOUNT_BALANCE_MODE_KEY,
  ACCOUNT_BALANCE_PLACE_KEY,
  INVOICE_LAYOUT_KEYS,
  LINE_GROUPING_SEED_KEY,
  PRODUCT_LINES_KEY,
  PRODUCT_TOTALS_PLACES_KEY,
} from "../invoices/invoice-layout";

/**
 * W-1504 PR-5b (R11, SA-Q5 default): the `settings.changed` row `SystemConfig.set` writes, one per changed key, in the
 * same transaction as the value. Values are copied only for a key the settings registry knows (`SETTINGS_REGISTRY`,
 * home `systemConfig`) that is not a secret; for any other key the row names the key only, so a token or a connection
 * secret is never copied into the trail.
 *
 * The API never value-imports `@routeflow/types` at runtime, so the registry's SystemConfig keys are copied here;
 * `settings-audit.spec.ts` pins the copy equal to the shared registry (the L-072 pattern). Edit both together.
 * The invoice layout switches come from `INVOICE_LAYOUT_KEYS`: invoice-layout.ts is the one file that may spell an
 * `invoice.hide*` / `invoice.show*` key (invoice-layout.sites.spec.ts).
 */
export const SETTINGS_AUDIT_VALUE_KEYS: readonly string[] = [
  "settings.taxRate",
  "settings.logoUrl",
  "settings.quickKeys",
  "settings.navLayout",
  "settings.receiptFooter",
  "settings.listColumns.vendorBills", // W-2855
  "settings.listColumns.orders", // W-2863
  "settings.listColumns.invoices",
  "settings.listColumns.customers",
  "settings.listColumns.products",
  "settings.listColumns.suppliers",
  "settings.listColumns.creditNotes",
  "settings.listColumns.purchaseOrders",
  "settings.listColumns.returns",
  "settings.listColumns.payments",
  "lists.defaultPageSize",
  "invoices.startMode",
  "invoice.ccRecipients",
  "invoice.ccAutomaticSends",
  "email.fromName",
  "email.fromEmail",
  "email.smtpHost",
  "email.smtpPort",
  "email.smtpUser",
  "email.smtpPassword",
  "email.smtpSecure",
  "email.sendingDomain",
  "anthropic.apiKey",
  "route.serviceTimeMinutes",
  "route.defaultStartTime",
  "route.averageSpeedKmh",
  "route.defaultDepotLat",
  "route.defaultDepotLng",
  "invoice.defaultTerms",
  "invoice.footerText", // W-1486
  ...Object.values(INVOICE_LAYOUT_KEYS),
  ACCOUNT_BALANCE_MODE_KEY, // IF-4b
  ACCOUNT_BALANCE_PLACE_KEY, // W-3739
  LINE_GROUPING_SEED_KEY, // W-1485 PR-4
  PRODUCT_TOTALS_PLACES_KEY, // W-2719
  PRODUCT_LINES_KEY,
  "invoice.depositDefaultPercent",
  "invoice.depositCollectAtOrder",
  "costing.method",
  "margin.floor.default",
  "margin.floor.category.*",
  "remittance.config",
  "pricing.tierLabels",
  "pricing.tierRules",
  "units.orderUnit",
  "units.invoiceUnit",
  "receipts.email.perOrder",
  "receipts.email.perTenantPerDay",
  "receipts.email.perAddressPerDay",
  "tobacco.excludeFromMainAnalytics",
  "selling_restrictions.enabled",
  "selling_restrictions.governing_address",
  "notifications.staffCc",
  "signup.firstRun",
];

/**
 * Keys whose own writer already records the change, so `SystemConfig.set` does not write a second row:
 * `anthropic.apiKey` (SA-1102 A-1(d), last 4 characters only) and `settings.navLayout` (#4660's
 * `settings.navLayout.update` / `.reset`, registered in the audit registry by this PR).
 */
export const SETTINGS_KEYS_WITH_OWN_AUDIT_ROW: ReadonlySet<string> = new Set([
  "anthropic.apiKey",
  "settings.navLayout",
]);

/** The settings registry row that lists the key (the exact key, or its `prefix.*` row), or null. */
function registryRow(key: string): string | null {
  return (
    SETTINGS_AUDIT_VALUE_KEYS.find((k) =>
      k.endsWith(".*") ? key.startsWith(k.slice(0, -1)) && key.length > k.length - 1 : k === key,
    ) ?? null
  );
}

/** True when the settings registry lists the key, as an exact key or under a `prefix.*` row. */
export function settingKeyRegistered(key: string): boolean {
  return registryRow(key) !== null;
}

/** R-597 F6: the remittance blob's bank numbers are kept to their last 4 in the trail. */
const REMITTANCE_KEY = "remittance.config";
const REMITTANCE_MASKED = ["accountNumber", "routingNumber"];

function parseObject(raw: string | null): Record<string, unknown> | null | undefined {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined; // unreadable: copy nothing
  }
}

/** Masked before/after and the fields that changed (by their full values), or null when a side is unreadable. */
function maskRemittance(before: string | null, after: string) {
  const b = parseObject(before);
  const a = parseObject(after);
  if (b === undefined || !a) return null;
  const mask = (o: Record<string, unknown>) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(o).map(([k, v]) =>
          REMITTANCE_MASKED.includes(k) && typeof v === "string" && v
            ? [k, `••••${v.slice(-4)}`]
            : [k, v],
        ),
      ),
    );
  const changed = [...new Set([...Object.keys(b ?? {}), ...Object.keys(a)])]
    .filter((k) => JSON.stringify(b?.[k]) !== JSON.stringify(a[k]))
    .sort();
  return { before: b ? mask(b) : null, after: mask(a), changed };
}

/** W-2719: the list of product lines is long, so its row holds only the products `one` has and `other` doesn't. */
function onlyIn(one: string | null, other: string | null): string {
  const id = (line: string, product: string) => JSON.stringify([line, product]);
  const had = new Set(
    parseProductLines(other).flatMap((l) => l.products.map((p) => id(l.name, p))),
  );
  const lines = parseProductLines(one).map(({ name, products }) => ({
    name,
    products: products.filter((p) => !had.has(id(name, p))),
  }));
  return JSON.stringify(lines.filter((l) => l.products.length));
}

/**
 * One `settings.changed` row for a value that moved (an unchanged re-save writes none). `before` is the stored value
 * read under the row lock (null when the key did not exist), `after` the value written, both in plaintext as the caller
 * sees them; `secret` keys never carry either. When no value is copied, `extra` is `{ key }` alone: the audit scanner
 * (#4697) accepts a bare `{ key }` for any setting, but refuses a credential-named key that carries anything else.
 * R-597: a key under a `prefix.*` row records the row as `key` and the admin-entered rest as `item`, so a category
 * named "Game Tokens" never reaches the scanned field (F1); a secret is never compared, so every save of one is
 * recorded (F3); remittance bank numbers are kept to their last 4, with the changed fields named (F6).
 */
export async function auditSettingChange(
  tx: AuditTx,
  args: {
    tenantId: string;
    key: string;
    before: string | null;
    after: string;
    secret: boolean;
    actor: AuditActor;
  },
): Promise<void> {
  if (SETTINGS_KEYS_WITH_OWN_AUDIT_ROW.has(args.key)) return;
  if (!args.secret && args.before === args.after) return;
  if (args.key === PRODUCT_LINES_KEY) {
    const { before, after } = args;
    args = { ...args, before: before && onlyIn(before, after), after: onlyIn(after, before) };
  }
  const row = args.secret ? null : registryRow(args.key);
  const copied = !row
    ? null
    : args.key === REMITTANCE_KEY
      ? maskRemittance(args.before, args.after)
      : { before: args.before, after: args.after, changed: undefined };
  const named =
    row?.endsWith(".*") && copied
      ? { key: row, item: args.key.slice(row.length - 1) }
      : { key: args.key };
  await writeAuditEvent(tx, {
    tenantId: args.tenantId,
    action: "settings.changed",
    entity: { type: "SystemConfig", id: args.key },
    actor: args.actor,
    before: copied && copied.before !== null ? { value: copied.before } : null,
    after: copied ? { value: copied.after } : null,
    refs: [],
    extra: copied
      ? { ...named, values: true, ...(copied.changed ? { changed: copied.changed } : {}) }
      : named,
  });
}
