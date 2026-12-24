/**
 * Stable, structured audit action codes for platform-admin (super-admin) actions.
 *
 * The global AuditInterceptor records a generic row for every mutation (e.g.
 * `PATCH /platform-admin/tenants/<id>/status` with tenantId=null), which never
 * surfaces when the audit log is filtered by the affected tenant. To make
 * platform actions traceable per-tenant, PlatformAdminService emits its OWN
 * rows with these codes, keyed to the TARGET tenant (tenantId=<target>,
 * userId=<super-admin>, entityType="tenant", entityId=<target>).
 *
 * Codes are the source of truth: the API maps them to `actionLabel` on read and
 * serves them to the audit-log filter dropdown via the /audit-logs/facets
 * endpoint, so the label lives in exactly one place.
 */
export const ADMIN_AUDIT_ENTITY = "tenant" as const;

export const AdminAuditAction = {
  TENANT_CREATED: "TENANT_CREATED",
  TENANT_WORKSPACE_ID_CHANGED: "TENANT_WORKSPACE_ID_CHANGED",
  TENANT_SUSPENDED: "TENANT_SUSPENDED",
  TENANT_REACTIVATED: "TENANT_REACTIVATED",
  TENANT_STATUS_CHANGED: "TENANT_STATUS_CHANGED",
  TENANT_PLAN_CHANGED: "TENANT_PLAN_CHANGED",
  TENANT_TRIAL_EXTENDED: "TENANT_TRIAL_EXTENDED",
  TENANT_SUBSCRIPTION_ACTIVATED: "TENANT_SUBSCRIPTION_ACTIVATED",
  /**
   * The billing MARKER of a manual activation, written INSIDE its transaction (so it exists exactly when the
   * activation does). A completed card checkout reads the latest one, under the same tenant row lock, to know
   * whether the tenant moved to manual invoicing after the checkout session was created. NOT the post-commit
   * TENANT_SUBSCRIPTION_ACTIVATED trail row, which is best-effort (AuditService swallows write errors) and
   * lands after the commit.
   */
  TENANT_MANUAL_ACTIVATION_MARKER: "TENANT_MANUAL_ACTIVATION_MARKER",
  /**
   * SA-733r11/r12 (row 385): APPEND-ONLY correction markers read by the catch-up beside the activation markers
   * (never an edit of the original row). VOID `{ voidsMarkerId, reason, actor, ownerApprovedAt }`: that activation's
   * window is NOT paid coverage. RESTORE `{ restoresMarkerId, ... }`: undoes a VOID (the latest of the two per
   * activation marker wins, by createdAt then id). BILLING_START_OVERRIDE `{ billingStart, reason, actor,
   * ownerApprovedAt }`: the catch-up floor, an anchor 1st at 12:00Z not before go-live.
   */
  TENANT_MANUAL_ACTIVATION_COVERAGE_VOID: "TENANT_MANUAL_ACTIVATION_COVERAGE_VOID",
  TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE: "TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE",
  TENANT_BILLING_START_OVERRIDE: "TENANT_BILLING_START_OVERRIDE",
  /** SA-733r9: a catch-up line under Stripe's $0.50 minimum was forgiven (one row per session id). */
  CATCHUP_MINIMUM_FORGIVEN: "catchup.minimum-forgiven",
  TENANT_DELETED: "TENANT_DELETED",
  TENANT_CONFIG_UPDATED: "TENANT_CONFIG_UPDATED",
  TENANT_ADMIN_PASSWORD_RESET: "TENANT_ADMIN_PASSWORD_RESET",
  TENANT_SIGNUP_EMAIL_RESENT: "TENANT_SIGNUP_EMAIL_RESENT",
  TENANT_ADMIN_CREATED: "TENANT_ADMIN_CREATED",
  ADDON_ENABLED: "ADDON_ENABLED",
  ADDON_DISABLED: "ADDON_DISABLED",
  ADDON_COMPED: "ADDON_COMPED",
  ADDON_UNCOMPED: "ADDON_UNCOMPED",
  /** A duplicate checkout was cancelled; its first invoice was charged and has to be refunded in Stripe. */
  STRIPE_DUPLICATE_CHECKOUT: "STRIPE_DUPLICATE_CHECKOUT",
  /** A checkout add-on (its row, or its item) had no usable quantity: any item was removed (or the SKU left off the checkout) and nothing is billed for it. */
  ADDON_CHECKOUT_ITEM_UNUSABLE: "ADDON_CHECKOUT_ITEM_UNUSABLE",
  /** A PAID checkout was refused because no Stripe customer / subscription row exists to verify it against. */
  STRIPE_PAID_CHECKOUT_NOT_APPLIED: "STRIPE_PAID_CHECKOUT_NOT_APPLIED",
  /** B1153: a settled card checkout turned a manual-pay (bank transfer) business's manual invoicing off. */
  STRIPE_CARD_REPLACED_MANUAL_PAY: "STRIPE_CARD_REPLACED_MANUAL_PAY",
  /** A checkout's bank debit (ACH) FAILED after the tenant was linked to its subscription: it was never activated by it. */
  STRIPE_ASYNC_PAYMENT_FAILED: "STRIPE_ASYNC_PAYMENT_FAILED",
  /** A checkout listed add-on SKUs that no recognised Stripe item carries: not billed, no second item created. */
  ADDON_CHECKOUT_ITEMS_UNRECOGNISED: "ADDON_CHECKOUT_ITEMS_UNRECOGNISED",
  /** A subscription.updated event named a Stripe subscription this account/mode does not have: not treated as deleted. */
  STRIPE_SUBSCRIPTION_NOT_FOUND: "STRIPE_SUBSCRIPTION_NOT_FOUND",
  /** F4: an invoice was paid while an admin had the tenant READ_ONLY (or it is CANCELLED): the status was NOT changed. */
  PAID_WHILE_ADMIN_LOCKED: "PAID_WHILE_ADMIN_LOCKED",
  /** W-1509 (SA-1535 C4 PR-B): a checkout linked or activated a subscription on a business whose class is not PRODUCTION. */
  CHECKOUT_ON_NON_PRODUCTION: "CHECKOUT_ON_NON_PRODUCTION",
  /** A completed checkout could not push the tenant's price to its Stripe subscription, and a redelivery cannot fix it. */
  STRIPE_PRICE_PUSH_BLOCKED: "STRIPE_PRICE_PUSH_BLOCKED",
  /** A CANCELLED / delete went ahead because Stripe 404'd the subscription while the customer still exists. */
  STRIPE_SUB_NOT_FOUND_TERMINATED: "STRIPE_SUB_NOT_FOUND_TERMINATED",
  /** The subscription AND its customer are 404 in Stripe: a wrong account / mode is suspected; nothing was changed. */
  STRIPE_KEY_MODE_MISMATCH: "STRIPE_KEY_MODE_MISMATCH",
  /** A tenant's 100% coupon ended: its add-ons that never had a Stripe item stay UNBILLED (never auto-billed). */
  ADDON_COUPON_ENDED_UNBILLED: "ADDON_COUPON_ENDED_UNBILLED",
  ADDON_MANUAL_INVOICE_DUE: "ADDON_MANUAL_INVOICE_DUE",
  ADDON_MANUAL_INVOICE_STOP: "ADDON_MANUAL_INVOICE_STOP",
  /** B1102: a catalog add-on's includedAtPlan names no plan; a background path skipped billing it (meta: sku, value). */
  ADDON_CATALOG_INVALID: "ADDON_NOT_BILLED_CATALOG_INVALID",
  /** SA-788 (b): the daily add-on invariant found a row that should not be in that state (meta: invariant, rowId, sku). */
  ADDON_INVARIANT_BROKEN: "ADDON_INVARIANT_BROKEN",
  /** SA-815d: an add-on row an admin priced above zero that no card item bills (catalog $0 / unlisted / custom price); meta: sku, rowId, priceSnapshot. */
  ADDON_PRICED_NOT_BILLED: "ADDON_PRICED_NOT_BILLED",
  /** G1a: a stranded Stripe add-on item (no row holds it) was removed after a skipped admin-only bill; meta: sku, itemId, reason, subscriptionId. */
  ADDON_STRANDED_ITEM_REMOVED: "ADDON_STRANDED_ITEM_REMOVED",
  /** G1a: a stranded Stripe add-on item could not be removed (or the subscription's items could not be read): it may still bill, reconcile by hand; meta: sku, itemIds, reason, subscriptionId. */
  ADDON_STRANDED_ITEM_STUCK: "ADDON_STRANDED_ITEM_STUCK",
  /** G1a: an unheld card item for an add-on was too new to remove safely (under ten minutes old); the tenant is flagged for reconcile; meta: sku, itemId, reason, subscriptionId. */
  ADDON_STRANDED_ITEM_SPARED: "ADDON_STRANDED_ITEM_SPARED",
  IMPERSONATION_STARTED: "IMPERSONATION_STARTED",
  TENANT_CLASS_CHANGED: "TENANT_CLASS_CHANGED",
  FEATURE_OVERRIDE_SET: "FEATURE_OVERRIDE_SET",
  FEATURE_OVERRIDE_REVOKED: "FEATURE_OVERRIDE_REVOKED",
  // WP11: one saved set of feature changes (meta = the change set as data); and its undo (meta.undoOf = the set's audit id).
  FEATURE_CHANGE_SET_APPLIED: "FEATURE_CHANGE_SET_APPLIED",
  FEATURE_CHANGE_SET_UNDONE: "FEATURE_CHANGE_SET_UNDONE",
  BUSINESS_PROFILE_APPLIED: "BUSINESS_PROFILE_APPLIED",
  ENTITLEMENTS_MODE_CHANGED: "ENTITLEMENTS_MODE_CHANGED",
  FEATURE_DIFF_EXPLAINED: "FEATURE_DIFF_EXPLAINED",
  CONFIG_SNAPSHOT_RESTORED: "CONFIG_SNAPSHOT_RESTORED",
  CONFIG_SNAPSHOT_FLAG_CHANGED: "CONFIG_SNAPSHOT_FLAG_CHANGED",
  /** SA-775: the platform-wide pause on AUTOMATIC tenant locks was switched (meta: paused, reason, previous). */
  PLATFORM_AUTO_LOCKS_SWITCHED: "PLATFORM_AUTO_LOCKS_SWITCHED",
  // #2159 S1 — wholesaler onboarding cases. tenantId is null until the case is activated.
  ONBOARDING_CASE_CREATED: "ONBOARDING_CASE_CREATED",
  ONBOARDING_STAGE_ADVANCED: "ONBOARDING_STAGE_ADVANCED",
  ONBOARDING_STEP_WAIVED: "ONBOARDING_STEP_WAIVED",
  // #2159 S2 — the intake link.
  ONBOARDING_LINK_ISSUED: "ONBOARDING_LINK_ISSUED",
  ONBOARDING_LINK_REVOKED: "ONBOARDING_LINK_REVOKED",
  // Manual invoices due (PR1): the issuer's notices, written in the issuing transaction.
  RF_INVOICE_ISSUED: "RF_INVOICE_ISSUED",
  RF_INVOICE_NEEDS_PRICE: "RF_INVOICE_NEEDS_PRICE",
  RF_INVOICE_STALE_PERIOD: "RF_INVOICE_STALE_PERIOD",
  // B1250: an issue attempt threw (a read or write failed); one notice per tenant per period.
  RF_INVOICE_ISSUE_FAILED: "RF_INVOICE_ISSUE_FAILED",
  // Manual invoices due (PR2): the office's actions on an invoice, written in the action's transaction.
  RF_INVOICE_MARKED_PAID: "RF_INVOICE_MARKED_PAID",
  RF_INVOICE_REOPENED: "RF_INVOICE_REOPENED",
  RF_INVOICE_VOIDED: "RF_INVOICE_VOIDED",
  RF_INVOICE_IRREGULAR_PERIOD: "RF_INVOICE_IRREGULAR_PERIOD",
  RF_INVOICE_SENT: "RF_INVOICE_SENT",
  RF_INVOICE_PARTLY_COVERED: "RF_INVOICE_PARTLY_COVERED",
  // Counter day close (SA-750r3): a tenant operator or admin reopened a closed till window. Written INSIDE the reopen transaction
  // (entityType "CounterDayClose", meta = the snapshot that was in force), so the old figures are never lost.
  COUNTER_DAY_CLOSE_REOPENED: "COUNTER_DAY_CLOSE_REOPENED",
  // Counter drawer (W-819): a tenant admin corrected a counted opening float. Written INSIDE the correction transaction
  // (entityType "CounterDrawerEvent", meta = {registerKey, windowStart, from, to, reason}).
  COUNTER_FLOAT_CORRECTED: "COUNTER_FLOAT_CORRECTED",
  // Feature-config writes (FeatureConfigService): logged under their own entity type, so the
  // Audit Log tab labels them instead of printing the raw code. Values equal the service's
  // FEATURE_CONFIG_SET_ACTION / FEATURE_CONFIG_CLEARED_ACTION (pinned by the constant spec).
  FEATURE_CONFIG_SET: "FEATURE_CONFIG_SET",
  FEATURE_CONFIG_CLEARED: "FEATURE_CONFIG_CLEARED",
  // Mobile app install links (row 559): a super admin changed the global "Get the app" URLs; meta = { previous, next }.
  APP_LINKS_UPDATED: "APP_LINKS_UPDATED",
  // AI limits PR-1: a super admin set, changed or cleared one business's monthly AI allowance; meta = { from, to } (whole USD or null).
  TENANT_AI_CAP_CHANGED: "TENANT_AI_CAP_CHANGED",
  // W-1464 (mail wall): a super admin replaced one Test business's allowed mail addresses; meta = { count } only, never an address.
  MAIL_WALL_CHANGED: "MAIL_WALL_CHANGED",
  // SA-789 F1: a regulated return or credit note could not be booked on the ledger (its sold line resolves
  // nowhere); meta = ids only. The return / credit note itself went through.
  REGULATED_REVERSAL_UNBOOKED: "REGULATED_REVERSAL_UNBOOKED",
  // R-2 (SA-1297): a super admin recorded a staff refund of a tenant's yearly payment (a record only; nothing moved). Written in
  // the same transaction as the refund.staff BillingEvent; meta = { invoiceId, providerRef, refundDate, message }.
  TENANT_STAFF_REFUND_RECORDED: "TENANT_STAFF_REFUND_RECORDED",
  /** W-2917: someone pressed Ask to Pay. Who got the mail is the BillingNotificationLog row beside it. */
  TENANT_PAY_REQUESTED: "TENANT_PAY_REQUESTED",
  // B1659 link guard P1 (R-1649): the daily order/invoice check ran; ONE platform row per run (tenantId null), the job's memory
  // for "new / still open / fixed". meta = ids and counts only, never a name or an amount.
  OUT_OF_STEP_REPORT_RUN: "OUT_OF_STEP_REPORT_RUN",
} as const;

export type AdminAuditActionCode = (typeof AdminAuditAction)[keyof typeof AdminAuditAction];

/** Human-readable label per action code — the single source shown in every admin UI. */
export const ADMIN_AUDIT_ACTION_LABELS: Record<AdminAuditActionCode, string> = {
  TENANT_CREATED: "Tenant created",
  TENANT_WORKSPACE_ID_CHANGED: "Workspace ID changed",
  TENANT_SUSPENDED: "Tenant suspended",
  TENANT_REACTIVATED: "Tenant reactivated",
  TENANT_STATUS_CHANGED: "Status changed",
  TENANT_PLAN_CHANGED: "Plan changed",
  TENANT_TRIAL_EXTENDED: "Trial extended",
  TENANT_SUBSCRIPTION_ACTIVATED: "Subscription activated (manual)",
  TENANT_MANUAL_ACTIVATION_MARKER: "Manual activation recorded (billing marker)",
  TENANT_MANUAL_ACTIVATION_COVERAGE_VOID: "Manual activation coverage voided (billing correction)",
  TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE:
    "Manual activation coverage restored (billing correction)",
  TENANT_BILLING_START_OVERRIDE: "Billing start set (billing correction)",
  "catchup.minimum-forgiven": "Catch-up line under the card minimum forgiven",
  TENANT_DELETED: "Tenant deleted",
  TENANT_CONFIG_UPDATED: "Configuration updated",
  TENANT_ADMIN_PASSWORD_RESET: "Admin password reset",
  TENANT_SIGNUP_EMAIL_RESENT: "Sign-up email sent again",
  TENANT_ADMIN_CREATED: "Admin account created",
  ADDON_ENABLED: "Add-on enabled",
  ADDON_DISABLED: "Add-on disabled",
  ADDON_COMPED: "Add-on granted as a comp (free, not billed)",
  ADDON_UNCOMPED: "Add-on comp removed (now billable)",
  STRIPE_DUPLICATE_CHECKOUT: "Duplicate checkout (refund needed)",
  ADDON_CHECKOUT_ITEM_UNUSABLE: "Checkout add-on not billed (no usable quantity)",
  STRIPE_PAID_CHECKOUT_NOT_APPLIED: "Paid checkout not applied (reconcile in Stripe)",
  STRIPE_CARD_REPLACED_MANUAL_PAY: "Card payment replaced manual invoicing (check open invoices)",
  STRIPE_ASYNC_PAYMENT_FAILED: "Bank debit failed (checkout not paid)",
  ADDON_CHECKOUT_ITEMS_UNRECOGNISED: "Checkout add-on items not recognised (check Stripe)",
  STRIPE_SUBSCRIPTION_NOT_FOUND: "Stripe subscription not found (check account/mode)",
  PAID_WHILE_ADMIN_LOCKED: "Paid while locked (refund or reinstate deliberately)",
  CHECKOUT_ON_NON_PRODUCTION: "Checkout on a business that is not production (check its class)",
  STRIPE_PRICE_PUSH_BLOCKED: "Price not pushed to Stripe (check the subscription)",
  STRIPE_SUB_NOT_FOUND_TERMINATED: "Terminated: Stripe subscription not found (customer present)",
  STRIPE_KEY_MODE_MISMATCH: "Stripe key/mode mismatch suspected (nothing changed)",
  ADDON_COUPON_ENDED_UNBILLED: "Coupon ended: add-ons still unbilled (decide)",
  ADDON_MANUAL_INVOICE_DUE: "Add-on to invoice manually",
  ADDON_MANUAL_INVOICE_STOP: "Add-on to stop invoicing manually",
  ADDON_NOT_BILLED_CATALOG_INVALID: "Add-on not billed (catalog setting invalid)",
  ADDON_INVARIANT_BROKEN: "Add-on invariant broken (check the tenant's add-ons)",
  OUT_OF_STEP_REPORT_RUN: "Daily order and invoice check ran (ids and counts only)",
  ADDON_PRICED_NOT_BILLED: "Add-on priced but not billed by card (set up its billing)",
  ADDON_STRANDED_ITEM_REMOVED: "Stranded add-on card item removed (customer credited)",
  ADDON_STRANDED_ITEM_STUCK: "Stranded add-on card item not removed (reconcile in Stripe)",
  ADDON_STRANDED_ITEM_SPARED:
    "Add-on card item possibly stranded (too new to remove; check in Stripe)",
  IMPERSONATION_STARTED: "Impersonation started",
  TENANT_CLASS_CHANGED: "Class changed",
  FEATURE_OVERRIDE_SET: "Feature override set",
  FEATURE_OVERRIDE_REVOKED: "Feature override revoked",
  FEATURE_CHANGE_SET_APPLIED: "Feature changes saved",
  FEATURE_CHANGE_SET_UNDONE: "Feature changes undone",
  BUSINESS_PROFILE_APPLIED: "Business profile applied",
  ENTITLEMENTS_MODE_CHANGED: "Entitlements mode changed",
  FEATURE_DIFF_EXPLAINED: "Feature resolver diff explained",
  CONFIG_SNAPSHOT_RESTORED: "Configuration snapshot restored",
  CONFIG_SNAPSHOT_FLAG_CHANGED: "Config snapshot flag changed",
  PLATFORM_AUTO_LOCKS_SWITCHED: "Automatic locks switched",
  ONBOARDING_CASE_CREATED: "Onboarding case created",
  ONBOARDING_STAGE_ADVANCED: "Onboarding stage advanced",
  ONBOARDING_STEP_WAIVED: "Onboarding step waived",
  ONBOARDING_LINK_ISSUED: "Onboarding intake link issued",
  ONBOARDING_LINK_REVOKED: "Onboarding intake link revoked",
  RF_INVOICE_ISSUED: "RouteFlow invoice issued",
  RF_INVOICE_NEEDS_PRICE: "RouteFlow invoice not issued (no price)",
  RF_INVOICE_STALE_PERIOD: "RouteFlow invoice not issued (stale period)",
  RF_INVOICE_ISSUE_FAILED: "RouteFlow invoice not issued (issue failed)",
  RF_INVOICE_MARKED_PAID: "RouteFlow invoice marked paid",
  RF_INVOICE_REOPENED: "RouteFlow invoice reopened",
  RF_INVOICE_VOIDED: "RouteFlow invoice voided",
  RF_INVOICE_IRREGULAR_PERIOD: "RouteFlow invoice needs review (irregular period)",
  RF_INVOICE_SENT: "RouteFlow invoice emailed",
  RF_INVOICE_PARTLY_COVERED: "RouteFlow invoice partly covered by manual activation",
  COUNTER_DAY_CLOSE_REOPENED: "Counter day close reopened",
  COUNTER_FLOAT_CORRECTED: "Counter opening float corrected",
  FEATURE_CONFIG_SET: "Feature setting changed",
  FEATURE_CONFIG_CLEARED: "Feature setting cleared",
  APP_LINKS_UPDATED: "Mobile app links updated",
  TENANT_AI_CAP_CHANGED: "AI allowance changed",
  MAIL_WALL_CHANGED: "Allowed mail addresses changed",
  REGULATED_REVERSAL_UNBOOKED: "Regulated reversal not booked (support to resolve)",
  TENANT_STAFF_REFUND_RECORDED: "Staff refund recorded",
  TENANT_PAY_REQUESTED: "Ask to Pay pressed",
};

/** Facet list for the audit-log filter dropdown (code + label), ordered as declared. */
export const ADMIN_AUDIT_ACTION_FACETS: ReadonlyArray<{
  code: AdminAuditActionCode;
  label: string;
}> = (Object.keys(ADMIN_AUDIT_ACTION_LABELS) as AdminAuditActionCode[]).map((code) => ({
  code,
  label: ADMIN_AUDIT_ACTION_LABELS[code],
}));

/** Returns the friendly label for a known admin action code, or null for legacy/interceptor rows. */
export function adminAuditActionLabel(action: string): string | null {
  return (ADMIN_AUDIT_ACTION_LABELS as Record<string, string>)[action] ?? null;
}
