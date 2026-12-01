import { writeAuditEvent, type AuditTx } from "../audit/audit-event";
import type { AuditActor } from "../audit/request-actor";
import { INVOICE_LAYOUT_KEYS } from "../invoices/invoice-layout";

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
  ...Object.values(INVOICE_LAYOUT_KEYS),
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
  "credit_limit.enforce_new_orders",
  "credit_limit.enforce_delivery",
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

/** True when the settings registry lists the key, as an exact key or under a `prefix.*` row. */
export function settingKeyRegistered(key: string): boolean {
  return SETTINGS_AUDIT_VALUE_KEYS.some((k) =>
    k.endsWith(".*") ? key.startsWith(k.slice(0, -1)) && key.length > k.length - 1 : k === key,
  );
}

/**
 * One `settings.changed` row for a value that moved (an unchanged re-save writes none). `before` is the stored value
 * read under the row lock (null when the key did not exist), `after` the value written, both in plaintext as the caller
 * sees them; `secret` keys never carry either. When no value is copied, `extra` is `{ key }` alone: the audit scanner
 * (#4697) accepts a bare `{ key }` for any setting, but refuses a credential-named key that carries anything else.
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
  if (args.before === args.after) return;
  const values = !args.secret && settingKeyRegistered(args.key);
  await writeAuditEvent(tx, {
    tenantId: args.tenantId,
    action: "settings.changed",
    entity: { type: "SystemConfig", id: args.key },
    actor: args.actor,
    before: values && args.before !== null ? { value: args.before } : null,
    after: values ? { value: args.after } : null,
    refs: [],
    extra: values ? { key: args.key, values: true } : { key: args.key },
  });
}
