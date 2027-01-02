// ─── Machine-readable API error codes clients branch on (#2163) ─────────────────
//
// Web and mobile used to match these as string literals, so a server-side rename
// silently dropped a client back to generic copy. The client side imports the named
// constants below. The API cannot import this package at runtime (its dist runs this
// package's TypeScript source through node), so it keeps its own literal copy in
// `apps/api/src/common/api-error-codes.ts`, pinned here two ways: `satisfies
// ApiErrorCode` at compile time, and set-equality in
// `apps/api/src/common/api-error-codes-parity.spec.ts` (the L-072 pattern for enums).
//
// Where each code travels:
//   MAILBOX_*        — the ForbiddenException MESSAGE (`body.message`), mailbox connect/confirm.
//   ADDON_GATE       — `body.code` of AddonGuard's 403.
//   UNLINKED_ITEMS, PACK_SIZE_UNKNOWN, DUPLICATE_VENDOR_BILL — `body.code` of vendor-bill 409s.
//   CLEANUP_IMPORTED_DISABLED — `body.code` of the customers cleanup-preview / cleanup-imported
//                    409 (#2629, disabled until a real import marker exists).
//   ORDER_LINE_CHANGED — `body.code` of the order-line CAS 409 (invoice-from-order paths:
//                    qty/price/tax/pack changed mid-create; nothing billed, retriable).
//   COST_UNIT_CHECK — `body.code` of the 409 a cost write answers when it names its unit (`per`; W-2207):
//                    the figure looks like the other unit (body `asTyped`, `alt`, `factor`; nothing written; resend with
//                    `unitConfirmed` or the other `per`).
//   ORDER_REVISION_STALE — `body.code` of the 409 on PATCH /orders/:id/items when the client's
//                    `expectedRevisionNumber` is behind the order's latest revision (nothing written; reload).
//   INVOICE_STALE — `body.code` of the 409 on PATCH /invoices/:id when the client's `expectedUpdatedAt`
//                    is not the invoice's current updatedAt (another save landed; nothing written; reload).
//   INVOICE_PRODUCT_LINE_NEEDS_SALE — `body.code` of the 400 from POST /invoices, PATCH /invoices/:id and duplicate when an
//                    invoice-led business adds a product line to an invoice with no order (that form takes no stock; W-2587).
//   INVOICE_SWITCH_UNREADABLE — `body.code` of the 503 on an order line save when the invoice switch cannot be read (W-2574);
//                    nothing written, retry is safe.
//   INVOICE_VOID_DELIVERED_SALE — `body.code` of the 409 on the plain invoice void of an invoice-led business's delivered
//                    sale (W-2620): Void sale is the door, because it asks what came back. Nothing written.
//   INVOICE_SALE_NO_DRAFT_RETURN — `body.code` of the 409 on reopen and revert-to-draft of an invoice-led business's
//                    sale invoice (W-2616): it is edited as it stands. Nothing written.
//   INVOICE_EDIT_REFUSED — `body.code` of the 409 on PATCH /invoices/:id when an issued invoice cannot be edited in
//                    place (SA-1508); `body.reason` is an `InvoiceEditBlockReason`, `body.message` plain words. Nothing written.
//   UPDATE_FROM_ORDER_NOT_ALLOWED — `body.code` of the 409 on POST /invoices/:id/update-from-order (B1659) when the draft
//                    cannot be updated: `body.reason` an `UpdateFromOrderRefusal`, `body.nextStep` the step to offer. Nothing written.
//   UPDATE_FROM_ORDER_STALE — the 409 when the invoice, its new total or the order total moved since the preview. Re-read.
//   UPDATE_FROM_ORDER_CHOICE_MISSING — the 409 when a row that needs a choice has none; `body.keys` names the rows.
//   ORDER_INVOICE_SETTLE_FAILED — `body.code` of the 409 raised AFTER a ship/deliver status committed when its
//                    invoice could not be created, updated or checked (the status stays; open the order).
//   DELIVERY_DATE_IN_PAST — `body.code` of the 400 when a create / buyer-cart merge carries a
//                    requestedDeliveryDate before the TENANT's today (its own time zone; row 718). Today is
//                    allowed; `body.today` is the tenant's day (clients word the date-field error from it) and `body.requestedDeliveryDate` the refused day.
//   ORDER_INVOICES_NEED_REVIEW — `body.code` of the 409 when more would be billed on an order whose
//                    invoices no longer match its lines (orphaned invoice line / counter out of step,
//                    SA-687); nothing billed, NOT retriable until the invoices are reviewed.
//   PLAN_PRICE_INVALID — `body.code` of the 400 when a plan's monthly or annual price (catalog or a tenant's custom fee) is not a finite number;
//                    nothing was changed, fix the price (row 280).
//   NSF_LINE_UNTAXED — `body.code` of the 400 when an invoice write gives the NSF fee line a
//                    tax rate (#2656: the NSF line is never taxed; clients lock the field at 0).
//   SALE_LINE_RETURNED_CHECK — `body.code` of the 400 when a sale carries an unlisted line named as the returned-check
//                    fee (W-2606); nothing was created. The fee is added when the check is marked bounced.
//   BARCODE_TAKEN — `body.code` of the 409 a product barcode write answers when another product
//                    of the same tenant already holds the code (#2717 M1, SA-572b Q3); body also
//                    carries `barcode` and the holder's `productId`.
//   CODE_TAKEN     — `body.code` of the 409 when a product sku / unit code (a barcode answers
//                    BARCODE_TAKEN) is held by another ACTIVE product of the tenant (SA-603a); body
//                    carries `field` (sku | unitSku), `value`, the holder's `productId` and `productName`.
//   PRODUCT_CODE_IN_USE — `body.code` of the 400 a product create / update answers when its sku, barcode or unit code
//                    is already used by another active product; body carries `field` (sku | barcode | unitSku).
//   CATALOG_TOO_LARGE_FOR_CLEAR_ALL — `body.code` of the 409 from DELETE /products/clear-all AND DELETE /products/bulk (both soft-delete through one code-lock set) when that set holds more
//                    than 1,000 distinct codes (one advisory lock per code is held to COMMIT; Opus/SA #2860). Delete in smaller batches.
//   CODES_CHANGED — `body.code` of the 409 when a deactivation finds a live code of the product that was NOT in the
//                    code-lock set the writer took up front (the codes changed under it): retry (Opus #2860 R1).
//   HOLDERS_CHANGED — `body.code` of the 409 when `deactivateHolderIds` was sent on a reactivation but NOTHING blocks it any
//                    more (`holders: []`). A set that is merely stale/wrong answers with the conflict shape instead
//                    (CODE_TAKEN / BARCODE_TAKEN / NAME_TAKEN) carrying the CURRENT `holders[]` (SA-603i).
//   FAMILY_NOT_SELLABLE — `body.code` of the 400 when a FAMILY container (kind FAMILY) is named on an order, invoice,
//                    estimate or PO line; `productIds` names them (WS8: a family is non-stocked and non-sellable).
//   FAMILY_ROWS_CONFLICT — `body.code` of the 409 from POST /products/families and PATCH /products/:id/variants: `rows` lists
//                    EVERY conflicting row (see FamilyRowsConflictError), never just the first.
//   FAMILY_NOT_FOUND — `body.code` of the 404 from PATCH /products/:id/variants when `:id` is not a product of the tenant.
//   PRODUCT_PARENT_INVALID — `body.code` of the 400 when the parent named for a product cannot be used; `body.reason` is
//                    NOT_FOUND | SELF | VARIANT_PARENT | INACTIVE | HAS_VARIANTS. Nothing was written.
//   NAME_TAKEN     — `body.code` of the 409 when reactivating a product whose name an ACTIVE product of
//                    the same scope now holds (SA-603a/b); body carries the holder's `productId`/`productName`.
//   UNIT_NAME_TAKEN — `body.code` of the 409 when renaming a unit to a name another unit of the tenant already has
//                    (archived or not).
//   UNIT_RENAME_COLLISION — `body.code` of the 409 when a unit rename would give one product two levels the same name;
//                    `body.reason` is NAME (a product already has that name), DUPLICATE_LEVELS (two of its levels are
//                    linked to the unit), LINES_AT_OTHER_SIZE (orders or invoices already carry the new name at another
//                    size) or MIXED; `products` lists up to 10 `{id, name}` and `total` counts them all.
//                    Nothing was changed.
//   UNITS_RENAME_IN_PROGRESS — `body.code` of the 409 when a pack edit, level write or import confirmation could not get the
//                    tenant units lock within 3 s because a unit rename is running (or a rename could not get it within 5 s
//                    because writers hold it, or a pack edit could not get one product's lock because another save of that product holds it).
//                    The user-facing copy is neutral ("Another change is in progress"): the blocker is not always a rename. Nothing was changed; retry.
//   UNIT_ARCHIVED — `body.code` of the 409 when a product level is given a unit name that is ARCHIVED in Settings > Units
//                    and the product does not already use it (restore the unit first). Nothing was written.
//   TENANT_UNIT_LIMIT — `body.code` of the 409 when a person adds or restores a unit in Settings > Units while the tenant
//                    already has 200 ACTIVE units (SA-810); `body.limit` is the cap and `body.active` the active count.
//                    Archive one to free a slot. Nothing was written. A level write at the cap is never refused: it saves
//                    the level unlinked and its response carries `unitNotListed: [name]`.
//   UNIT_SIZE_IN_USE — `body.code` of the 409 when a product level's size would change (or a label move onto a size) while
//                    orders or invoices already carry that label at a different size. Nothing was written.
//   PRODUCT_PACK_STALE — `body.code` of the 409 from PATCH /products/:id when the pack the form read (expectedUnit,
//                    expectedUnitsPerBox, expectedTenantUnitId) no longer matches the product under its pack lock, e.g. a
//                    Settings > Units rename committed while the form was open (SA-797). Nothing was written; reload.
//   PRODUCT_PACK_PRECONDITION_REQUIRED — `body.code` of the 409 from PATCH /products/:id when a client sends `unit` or
//                    `unitsPerBox` WITHOUT its expected twin and the value differs from the stored one (SA-797a): an
//                    older app build that never sends the expected pack. An equal value (an echo) is accepted. Nothing
//                    was written; reloading cannot fix it, updating the app does.
//   VARIANT_NAME_PREFIX_ONLY — `body.code` of the 400 when a variant name is only its parent's name and the separator ("Acme - ",
//                    any case / spacing); `body.field` is "name". Nothing was written; type what makes the variant different.
//   RECIPE_IMMUTABLE — `body.code` of the 409 when a recipe that is ACTIVE or RETIRED is edited
//                    in place (#2717 M2, I3); clone it with POST /recipes/:id/versions instead.
//   RECIPE_CATEGORY_LOCKED — `body.code` of the 409 when a product that sits in a non-RETIRED
//                    recipe (as recipe product, family or component) changes its tracked category.
//   RECIPE_FAMILY_LOCKED — `body.code` of the 409 when a product in a DRAFT/ACTIVE recipe is re-parented
//                    (component) or has its unitsPerBox changed (family or recipe product);
//                    `body.reason` is PARENT or UNITS_PER_BOX (#2717 M2, SA-584 B2).
//   RECIPE_ACTIVE_CONFLICT — `body.code` of the 409 when another activation won the race for the
//                    same recipe product; re-read and retry.
//   RECIPE_VERSION_CONFLICT — `body.code` of the 409 when another new version took the number.
//   RECIPE_INVALID — `body.code` of a recipe create/edit rejection; `body.reason` names the rule
//                    (400 for a shape rule, 409 for a product that already has a recipe).
//   FAMILY_PRICE_AUTHORITY — `body.code` of the 409 a variant price write answers while the
//                    tenant's mixed_packs mode is on and the family owns the price; body carries
//                    `familyId`.
//   FAMILY_COPY_PRICE_REQUIRED — `body.code` of the 400 a family create answers when copyFamilyPrice is set and the
//                    family price is missing or rounds to <= 0 (nothing is written).
//   FIXED_WHOLE_BOXES / COMPOSED_UNIT_LINE / RECIPE_PACK_MISMATCH / COMPONENT_SUM_MISMATCH —
//                    `body.code` of a mixed-pack (FIXED) line write refusal (#2717 M3): loose pieces
//                    (400), a unit-aware line (400), a recipe pack size that differs from the line's
//                    (409), and component pieces that do not add up to the line's pieces (400, I12).
//   COMPOSITION_CORRUPT — `body.code` of the 500 when a line's stored composition does not divide
//                    into whole boxes; a server tripwire, never a client-fixable input.
//   COMPOSED_LINE_EDIT — `body.code` of the 409 when a DRAFT invoice edit changes a mixed-pack line
//                    by anything other than whole boxes or a price (#2717 M3).
//   INVENTORY_SETTING_INVALID — `body.code` of the 400 when PATCH /settings/inventory gets a
//                    `buyerOversell` that is not exactly "off" or "backorder"; `details.field` names it.
//   SETTING_PLATFORM_ONLY — `body.code` of the 403 a customer write of a setting marked `editableBy: "platform"` ("Only we change")
//                    or a setting write that names no actor kind answers with (W-1962 W1b); nothing is written.
//   TENANT_CONTEXT_REQUIRED — `body.code` of the 403 the messaging delivery-log / health / staff-email-settings
//                    endpoints answer when the caller has no tenant context (SUPER_ADMIN without an
//                    impersonated tenant): their unscoped client would read or write another tenant's rows.
//                    W-767: also the 403 of TenantRequiredInterceptor (enforced mode) for ANY SUPER_ADMIN write with
//                    no business in the session on a route that is not @PlatformScoped().
//   STAFF_CC_INVALID — `body.code` of the 400 a PUT /messaging/staff-email-settings answers for a
//                    bad "Also send to" list; `body.details` is `{ index, reason }` (WS4, SA-606).
//   CREDIT_NOTE_*  — `body.code` of the credit-note edit / reissue / void refusals (#2648, #2848; the
//                    SA-608 closed set). The client maps each to FIXED copy and never renders the
//                    server message. 409: VOID_NOT_EDITABLE (the note is void), RETURN_BACKED (edit the
//                    return instead), CREDIT_CONSUMED (credit used where a reversal cannot reach),
//                    OVER_HEADROOM (the new amount exceeds what the source invoice still allows),
//                    SOURCE_GONE (the source invoice is gone or no longer creditable), NO_SOURCE_CAP (a
//                    note with no source invoice can't be increased), CHANGED_CONCURRENTLY (another
//                    change was in progress, or the note changed mid-edit; retry), KEY_REUSED (the
//                    Idempotency-Key was used for a different edit). 400: KEY_REQUIRED (no
//                    Idempotency-Key), EXPIRY_PAST (the expiry is, or already was, in the past),
//                    EXPIRY_NOT_EDITABLE (only an ISSUED note's expiry can change), LINES_REQUIRED (a
//                    line-linked note must restate its lines), LINE_INVALID (a malformed credit line).
//                    B921: the Apply refusals, all 400: NOT_APPLICABLE (the note is already used up or void),
//                    EXPIRED (past its expiry date), CUSTOMER_MISMATCH (the note and the invoice belong to
//                    different customers), INVOICE_NOT_APPLICABLE (the invoice is in a status that takes no
//                    credit), NOTHING_TO_APPLY (the note has no balance left or the invoice is fully paid).
//   CUSTOMER_EMAIL_OR_USERNAME_TAKEN, CUSTOMER_SALES_AGENT_UNKNOWN — `body.code` of the two 400s a customer
//                    create answers (B981): the email or username is already a user of this business, or
//                    the chosen sales agent no longer exists. Clients map each to FIXED copy.
//   CUSTOMER_NUMBER_TAKEN — `body.code` of the 409 a typed customer number answers when another customer of the
//                    business has it (W-3827). `customerNumber` and `businessName` in the body name the two,
//                    `removed` is true when that other customer is a removed one.
//   CUSTOMER_NOT_LINKED — `body.code` of the 403 a CUSTOMER login gets from /orders when no live
//                    Customer record is linked to that user (B917, REG-B131 refusal, status unchanged).
//   TEXT_CELL_FORMULA_LEAD — `body.code` of the 400 a customer / tenant NAME write answers when the name
//                    starts with = + - @ or a tab/line break (B956, SA-629f); `body.field` names the
//                    field (businessName, contactName, displayName). Clients show FIXED copy with a
//                    human field label and never the server message.
//   B982 — codes the API threw as hand-typed literals, now named here. Each is `body.code` of the refusal
//                    its throw site names (value == key, byte-identical to what was sent):
//                    PLAN_GATE / PLAN_GATE_UNAVAILABLE (billing/plan-gate.ts, plan-flag-denial.ts), READ_ONLY
//                    (tenant-status.guard.ts: a blocked write on a READ_ONLY tenant; the same word is also a
//                    tenant STATUS value, which is not an error code), INSUFFICIENT_STOCK (the order-edit
//                    oversell 409), the INLINE_RETURN_* family (returns/inline-returns*.ts, returns.service.ts),
//                    UNIT_AWARE_LINE, MERGE_PACK_MISMATCH, ORDER_CHANGED_DURING_EDIT, CONCURRENT_UPDATE,
//                    MERGE_IN_PROGRESS, LOCK_UNAVAILABLE (order/customer contention), PO_ALREADY_BILLED,
//                    BILL_EXCEEDS_PO (vendor bills), INVOICE_HAS_UNSPENT_CREDIT (credit notes),
//                    HANDOFF_CODE_INVALID (auth handoff).
//   B987-A — orders / routes / products / selling-restrictions refusals, now named here (value == key, byte-identical to what
//                    was sent): the change-request family (CHANGE_REQUEST_*, CHANGE_WINDOW_CLOSED, EDIT_WINDOW_OPEN, INVALID_*),
//                    order line and credit guards (LINE_ALREADY_DELIVERED, ORDER_BELOW_RETURN_CREDIT, CREDIT_LIMIT_EXCEEDED,
//                    MERGE_CHOICE_REQUIRED, SOURCE_LINE_*, UNIT_AWARE_LINE_UNVERIFIABLE, UNIT_NOT_OFFERED), route dispatch
//                    (FEATURE_MODE, RUN_ALREADY_SETTLED, STOP_ALREADY_COMPLETED, STOP_SKIPPED) and the selling-restrictions
//                    409s (SELLING_RESTRICTED, SELLING_RESTRICTIONS_NOT_READY). Row 509 rule-target and rule-edit
//                    codes (RULE_*) are documented in ./restrictions-admin.ts. SELLING_RESTRICTED is also a suspension REASON
//                    value in recurring invoices / order templates, which is data, not an error code.
//   B987-B — vendor-bill / supplier-statement / inventory / invoice refusals, now named here (value == key, byte-identical to what
//                    was sent): PO_LINK_CONFLICT, PO_LINK_BROKEN, SCAN_ALREADY_POSTED (vendor-bill scan and PO link), the AI_* scan
//                    failures (AI_KEY_INVALID, AI_SCAN_REJECTED, AI_UNAVAILABLE, AI_PARSE_FAILED: vendor-bill and statement scans),
//                    INSUFFICIENT_UNASSIGNED, PO_LOT_PARTIALLY_CONSUMED, PO_HAS_LINKED_BILL, INVENTORY_LEDGER_GAP (inventory),
//                    ALLOCATIONS_EXCEED_PAYMENT, INVOICE_CHANGED_DURING_EDIT (invoices) and EMAIL_NOT_CONFIGURED / EMAIL_SEND_FAILED
//                    (invoice send, buyer merge verification email).
//   B987-C — billing / tenants / auth / authorizations / customers / promotions / platform-admin refusals, now named here (value == key,
//                    byte-identical to what was sent): ADDON_DEFAULT_GRANTED, EXPIRES_AT_MUST_BE_FUTURE, FEATURE_KEY_UNKNOWN,
//                    FEATURE_MODE_REQUIRES, FEATURE_REQUIRES_UNMET, PLAN_CHANGED_DURING_SUBSCRIBE (billing), FEATURES_UNAVAILABLE (tenants),
//                    HANDOFF_NOT_CONFIGURED, HANDOFF_ROLE_NOT_ALLOWED (auth handoff), REGULATED_AUTH_REQUIRED (authorizations),
//                    WALLET_LOCK_BUSY (customers), PROMOTION_ZERO_PRICE (promotions), UNEXPLAINED_DIFFS (platform-admin). The AI_* union in
//                    finance.ts is derived from the constants above.
//   B987-C (onboarding) — the onboarding case and intake refusals: INTAKE_ANSWERS_INVALID, INTAKE_ORDER_NOT_READY, INTAKE_SECTION_LOCKED,
//                    INTAKE_SECTION_NOT_REVIEWABLE, ONBOARDING_BOOKING_HAS_CASE, ONBOARDING_CASE_CLOSED, ONBOARDING_CASE_NOT_OPEN,
//                    ONBOARDING_GATE_BLOCKED, ONBOARDING_SIGN_OFF_NOT_AVAILABLE, ONBOARDING_STEP_BEHIND_GATE, ONBOARDING_STEP_NOT_PENDING,
//                    ONBOARDING_STEP_NOT_REACHED, ONBOARDING_STEP_WAIVED (value == key, byte-identical to what was sent).
//   B1029 (self-serve add-on billing) — ADDON_ANNUAL_NOT_SUPPORTED (the 409 of an add-on enable or quantity RAISE on an annual
//                    Stripe subscription; a decrease and a disable stay allowed) and ADDON_INCLUDED_IN_PLAN (the 409 of an enable of an
//                    add-on the tenant's plan already bundles, `includedAtPlan`). Both are `body.code` of the refusal and also `refusal.code`
//                    of GET /billing/proration-preview (billing "REFUSED"), so the confirm sheet and the enable call agree. Clients show
//                    the body's fixed copy or their own, never a Stripe message.
//   SA-1099 §6 (WP5) — ADDON_ALREADY_INCLUDED: the 409 of a SELF-SERVE enable of an add-on whose `grantsFlags` the workspace already
//                    holds without it (courtesy or otherwise), so buying it would add nothing; capacity packs are never refused. Same
//                    two seats as ADDON_INCLUDED_IN_PLAN (the enable body and `refusal.code` of the proration preview).
//   B808 — ADVANCE_CUSTOMER_MISMATCH (customers): the 400 of an advance-payment apply whose invoice belongs to a different
//                    customer than the advance (value == key); nothing is written.
//   W-1556 — ADVANCE_BALANCE_CHANGED (customers): the 409 of an advance apply whose advance was reversed or drawn below the
//                    amount between the read and the write; the apply is rolled back, nothing is written (refetch, retry).
//                    ADVANCE_REVERSED (invoices, credit notes): the 409 of a void, delete or release that would return money to a
//                    reversed (`:REVERSED`) advance; nothing is changed.
//   M11 (stackable add-on quantity) — the enable body's `quantity` is the TARGET total, so a stale page could cut a pack.
//                    ADDON_QUANTITY_CHANGED (409: `expectedQuantity` no longer matches the stored quantity; nothing was changed, refetch),
//                    ADDON_QUANTITY_NOT_INCREASED (409: a call carrying `expectedQuantity` is a buy-more and its target is not above it),
//                    ADDON_NOT_STACKABLE (400: quantity above 1 on a one-per-workspace SKU) and ADDON_RAISE_UNBILLED_ROW (409: raising
//                    an active row that no Stripe item bills; also `refusal.code` of the preview). Clients show their own fixed copy.
//   SA-690 (interim gate) — ADDON_BILLING_PENDING_CHECKOUT: the 409 of a Stripe Checkout start (the tenant's own, or the platform-admin
//                    link) while the tenant holds an active self-serve add-on that no Stripe item bills. Body {code, message}; the message
//                    names the add-ons and says to turn them off or contact support.
//   SA-693 (comp add-ons) — ADDON_COMP_MANAGED_BY_SUPPORT: the 409 of a self-serve add-on quantity change on an ACTIVE comp row
//                    (a platform grant, never billed). Same quantity stays a no-op and a disable stays allowed. Body {code, message}.
//                    ADDON_UNCOMP_STRIPE_UNAVAILABLE: the 409 of an admin uncomp on a tenant that has a Stripe subscription while Stripe is not
//                    configured (it would leave an active unbilled add-on); the comp is untouched. Body {code, message}.
//   SA-690 (checkout add-ons) — ADDON_CHECKOUT_ITEM_UNREADABLE: the 409 a checkout-completion webhook answers with (so Stripe retries) when
//                    a subscription item the checkout made for an add-on has no readable price or quantity and so cannot be attached to its row.
//                    ADDON_CHECKOUT_ITEM_MISSING: the 409 of a completion whose session/subscription metadata LISTS an add-on SKU that no
//                    recognised subscription item carries (e.g. the product was not expanded) — nothing is created for it (a second item would
//                    double-bill) and the platform is alerted. Body {code, message}.
//   B987-D — regulated / common refusals, now named here (value == key, byte-identical to what was sent): MONEY_INVARIANT (the 400 of
//                    assertMoneyInvariantsOrThrow; the pricing package's MoneyInvariantError keeps its own literal because pricing may not
//                    value-import this package), PARKED_REVERSALS_UNRESOLVED and PARKED_REVERSAL_UNRESOLVABLE (the 409s of the regulated
//                    report and the parked-reversal resolver), REGULATED_POD_REQUIRED (the 400s of the regulated proof-of-delivery guard).
//   B987-E1 — import and statement/payment refusals that now carry a code and structured fields (status and message unchanged):
//                    (IMPORT_COLUMN_NEEDS_ENTITLEMENT retired by SA-1193: a gated column is now skipped and named in `skippedColumns`.)
//                    INSIGHT_WINDOW_INVALID — `body.code` of the products export's 400 when its from/to window is refused; body carries
//                    `reason` (NOT_A_DAY | TO_NOT_A_DAY | FROM_NOT_A_DAY | BAD_GRAIN | TO_BEFORE_FROM | WINDOW_TOO_LONG | TOO_MANY_BUCKETS)
//                    and numeric params (maxMonths, buckets, maxBuckets) or a validated grain; the message is unchanged. Opt-in: other
//                    endpoints that map InsightWindowError keep their code-less body.
//                    STATEMENT_APPLY_* — `body.code` of the 400s of POST /supplier-statements/:id/apply (SA-634; status and message
//                    unchanged; numbers are the same rounded values the message interpolates): DISCARDED, NOT_MATCHED, NOTHING (no
//                    fields); DUPLICATE_BILL {billId: a REQUEST ECHO}; WRONG_SUPPLIER, BILL_VOID, BILL_DRAFT {billId, billNumber,
//                    line: CONFIRMED | IMPLIED_PAID}; NO_BACKING_LINE {billId, billNumber}; OVER_LINE {billId, billNumber, amount,
//                    lineAmount}; OVER_BALANCE {billId, billNumber, amount, remaining}. An unknown or other tenant's bill id stays the
//                    uncoded 404.
//                    SUPPLIER_PAYMENT_* / SUPPLIER_ALLOCATION* — `body.code` of the 400s of recording a supplier payment (SA-634; status and
//                    message unchanged): SUPPLIER_PAYMENT_NOT_POSITIVE {}; SUPPLIER_PAYMENT_FULLY_PAID {billId: a REQUEST ECHO of the path
//                    id}; SUPPLIER_PAYMENT_OVER_BALANCE {remaining}; SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT {allocatedTotal: the rounded
//                    requested sum the message prints, totalAmount: the request's UNROUNDED value}; SUPPLIER_ALLOCATION_WRONG_SUPPLIER and
//                    SUPPLIER_ALLOCATION_BILL_VOID {billId, billNumber}; SUPPLIER_ALLOCATION_OVER_BALANCE {billId, billNumber, amount,
//                    remaining}. An unknown or other tenant's bill id stays the uncoded 404.

//   Counter sales (POST /orders/counter-sale) — `body.code` of its refusals, raised BEFORE anything is written: 403
//                    COUNTER_SALES_DISABLED (the tenant's fulfilment capability has no counter); 409 WALK_IN_OPEN_CREDIT (the walk-in
//                    customer holds open credit that send would auto-apply); 400 WALK_IN_NO_ACCOUNT (a walk-in cannot buy on account),
//                    WALK_IN_WITH_CUSTOMER (customerId and walkIn together), COUNTER_CHECK_NUMBER_REQUIRED (a check needs its number),
//                    COUNTER_CHECK_POSTDATED (the check is dated after the tenant's today),
//                    IDEMPOTENCY_KEY_REQUIRED (the Idempotency-Key header is missing or blank: the till must send one per sale);
//                    403 PRICE_EDIT_NOT_PERMITTED (a line carries a real price change from a caller who may not edit prices).
//                    COUNTER_TENDER_SHORT (a zero tender), COUNTER_PAYMENT_EXCEEDS_TOTAL (card or check above the balance) and
//                    COUNTER_PAYMENT_NOT_RECORDED are NOT HTTP errors: the balance is server-computed, so these are the
//                    `paymentErrorCode` of a 201 whose sale committed but whose payment did not (`paymentRecorded: false`, the invoice
//                    stays open on account; the same Idempotency-Key retried with a corrected payment finishes it). A tender BELOW
//                    the balance is not an error: it records a PARTIAL payment (`paymentRecorded: true`, `balanceDue` > 0, no change).
//   Pickup mode (POST /orders/:id/pickup-complete) — `body.code`, raised BEFORE anything is written: 400 IDEMPOTENCY_KEY_REQUIRED, 400
//                    PICKUP_ONLY (the order is not a PICKUP order), 409 PICKUP_NOT_READY (DRAFT, PENDING, PARTIALLY_DELIVERED or
//                    CANCELLED); its payment refusals reuse the counter-sale codes above as the `paymentErrorCode` of a 200 whose hand-over
//                    committed but whose payment did not. An order create / buyer submit asking for a fulfilment method the business does
//                    not offer is 400 FULFIL_METHOD_NOT_OFFERED.
//   B1043 (invoice header-only PATCH, discount or shippingFee without items) — 409 INVOICE_TAX_STATE_STALE: the invoice's stored subtotal or
//                    tax does not match its lines, so the discount/shipping change cannot be priced safely; nothing is written. SA-814e: body
//                    {code, message, path} where path is DRAFT_EDIT or PRICE_ADJUSTMENT (INVOICE_TAX_STATE_STALE_COPY). 409 INVOICE_TOTAL_BELOW_PAID (B1046): the edit would take a DRAFT's total below the amount already paid
//                    or credited against it. Body {code, message}.

export const API_ERROR_CODES = {
  ADDON_GATE: "ADDON_GATE",
  MAILBOX_CONNECT_SECRET_MISMATCH: "mailbox_connect_secret_mismatch",
  MAILBOX_CONFIRM_IDENTITY_MISMATCH: "mailbox_confirm_identity_mismatch",
  UNLINKED_ITEMS: "UNLINKED_ITEMS",
  PACK_SIZE_UNKNOWN: "PACK_SIZE_UNKNOWN",
  DUPLICATE_VENDOR_BILL: "DUPLICATE_VENDOR_BILL",
  CLEANUP_IMPORTED_DISABLED: "CLEANUP_IMPORTED_DISABLED",
  ORDER_LINE_CHANGED: "ORDER_LINE_CHANGED",
  ORDER_REVISION_STALE: "ORDER_REVISION_STALE",
  COST_UNIT_CHECK: "COST_UNIT_CHECK",
  INVOICE_STALE: "INVOICE_STALE",
  // IF-7a 7a-2: `body.code` of the 409 on PATCH /settings/nav-layout when its `undoOf` row is no longer the newest
  // menu save, is itself an undo, or no longer matches the saved menu. Nothing written; reload.
  NAV_LAYOUT_CHANGED: "NAV_LAYOUT_CHANGED",
  // W-1497 PR-A, /layouts/dashboard. NO_TENANT: a platform admin with no business selected (403). ROLE_NOT_ALLOWED: only
  // an operator or a business admin keeps their own layout (403). VERSION_CONFLICT: the save named a stale version (409,
  // nothing written; `currentVersion` rides the body). The client never retries a PUT on its own.
  LAYOUT_NO_TENANT: "LAYOUT_NO_TENANT",
  LAYOUT_ROLE_NOT_ALLOWED: "LAYOUT_ROLE_NOT_ALLOWED",
  LAYOUT_VERSION_CONFLICT: "LAYOUT_VERSION_CONFLICT",
  // IF-1S PR 3: a PATCH /invoices/:id line edit on a sale billed by more than one live invoice (409; `orderId` and the
  // sale editor `path` ride the body). The sibling-group edit lands with IF-1S PR 8.
  INVOICE_SALE_HAS_SIBLINGS: "INVOICE_SALE_HAS_SIBLINGS",
  INVOICE_EDIT_REFUSED: "INVOICE_EDIT_REFUSED",
  // W-2592, a line edit from the invoice (`body.message` is plain words, nothing written). LINE_REFUSED: a line change the order
  // can't take (400). DETAIL_REFUSED: a detail that can't change beside it, named in the message (400). LINES_NOT_ALLOWED:
  // before delivery the caller must be able to change both orders and invoices (403). LINE_NEEDS_OWN_INVOICE: before delivery,
  // a product added to a split sale needs a separate invoice the sale doesn't have; it goes on a new invoice (409).
  INVOICE_SALE_LINE_REFUSED: "INVOICE_SALE_LINE_REFUSED",
  INVOICE_SALE_DETAIL_REFUSED: "INVOICE_SALE_DETAIL_REFUSED",
  INVOICE_LINES_NOT_ALLOWED: "INVOICE_LINES_NOT_ALLOWED",
  INVOICE_LINE_NEEDS_OWN_INVOICE: "INVOICE_LINE_NEEDS_OWN_INVOICE",
  // IF-1S.5: POST /invoices/:id/void-sale. NOT_A_SALE: not an invoice-led sale the void can take (use Void invoice);
  // ANSWER_MISSING: a shipped line has no KEPT / CAME_BACK answer (the body lists `orderItemIds`).
  INVOICE_VOID_SALE_NOT_A_SALE: "INVOICE_VOID_SALE_NOT_A_SALE",
  INVOICE_VOID_SALE_ANSWER_MISSING: "INVOICE_VOID_SALE_ANSWER_MISSING",
  // W-2588: the take-back void refuses a paid sale it cannot turn into credit; the server's sentence says why.
  INVOICE_VOID_SALE_TAKE_BACK_REFUSED: "INVOICE_VOID_SALE_TAKE_BACK_REFUSED",
  INVOICE_PRODUCT_LINE_NEEDS_SALE: "INVOICE_PRODUCT_LINE_NEEDS_SALE",
  INVOICE_SWITCH_UNREADABLE: "INVOICE_SWITCH_UNREADABLE",
  INVOICE_VOID_DELIVERED_SALE: "INVOICE_VOID_DELIVERED_SALE",
  INVOICE_SALE_NO_DRAFT_RETURN: "INVOICE_SALE_NO_DRAFT_RETURN",
  ORDER_INVOICES_NEED_REVIEW: "ORDER_INVOICES_NEED_REVIEW",
  // W-2588: an order delete refused because a payment on it is now customer credit (409, nothing written).
  ORDER_HAS_PAYMENT_CREDIT: "ORDER_HAS_PAYMENT_CREDIT",
  UPDATE_FROM_ORDER_NOT_ALLOWED: "UPDATE_FROM_ORDER_NOT_ALLOWED",
  UPDATE_FROM_ORDER_STALE: "UPDATE_FROM_ORDER_STALE",
  UPDATE_FROM_ORDER_CHOICE_MISSING: "UPDATE_FROM_ORDER_CHOICE_MISSING",
  ORDER_INVOICE_SETTLE_FAILED: "ORDER_INVOICE_SETTLE_FAILED",
  DELIVERY_DATE_IN_PAST: "DELIVERY_DATE_IN_PAST",
  NSF_LINE_UNTAXED: "NSF_LINE_UNTAXED",
  SALE_LINE_RETURNED_CHECK: "SALE_LINE_RETURNED_CHECK",
  BARCODE_TAKEN: "BARCODE_TAKEN",
  CODE_TAKEN: "CODE_TAKEN",
  PRODUCT_CODE_IN_USE: "PRODUCT_CODE_IN_USE",
  NAME_TAKEN: "NAME_TAKEN",
  UNIT_NAME_TAKEN: "UNIT_NAME_TAKEN",
  UNIT_RENAME_COLLISION: "UNIT_RENAME_COLLISION",
  UNITS_RENAME_IN_PROGRESS: "UNITS_RENAME_IN_PROGRESS",
  UNIT_ARCHIVED: "UNIT_ARCHIVED",
  TENANT_UNIT_LIMIT: "TENANT_UNIT_LIMIT",
  UNIT_SIZE_IN_USE: "UNIT_SIZE_IN_USE",
  PRODUCT_PACK_STALE: "PRODUCT_PACK_STALE",
  PRODUCT_PACK_PRECONDITION_REQUIRED: "PRODUCT_PACK_PRECONDITION_REQUIRED",
  /** 400 from product create / update, the family grid and the stock split: a variant name that is only its parent's name plus the separator ("Acme - "); there is no label to store. Nothing was written. */
  VARIANT_NAME_PREFIX_ONLY: "VARIANT_NAME_PREFIX_ONLY",
  HOLDERS_CHANGED: "HOLDERS_CHANGED",
  FAMILY_NOT_SELLABLE: "FAMILY_NOT_SELLABLE",
  /** 400 from PUT customer price overrides and POST/PATCH promotions: a FAMILY container is never priced or promoted; `productIds` names them. Use its variants. */
  FAMILY_NOT_PRICEABLE: "FAMILY_NOT_PRICEABLE",
  FAMILY_ROWS_CONFLICT: "FAMILY_ROWS_CONFLICT",
  /** 409 from POST /import/products when the file has a Family column and family pricing (mixed_packs) is on: grouping would re-price the products, so the whole file is refused and nothing is written. */
  IMPORT_FAMILY_PRICING_ON: "IMPORT_FAMILY_PRICING_ON",
  /** 400 from POST /import/products when a file with a Family column has more rows than IMPORT_FAMILY_MAX_ROWS (2500); `max` and `rows` are in the body. Split the file. */
  IMPORT_FAMILY_TOO_MANY_ROWS: "IMPORT_FAMILY_TOO_MANY_ROWS",
  /** 400 from POST /import/products and its preview: the `costRows` form field is not a list of row numbers ("2,13"). Nothing was written. */
  IMPORT_COST_ROWS_INVALID: "IMPORT_COST_ROWS_INVALID",
  /** `errorCode` of a failed background product import whose reason is not one the page names. */
  IMPORT_JOB_FAILED: "IMPORT_JOB_FAILED",
  FAMILY_NOT_FOUND: "FAMILY_NOT_FOUND",
  /** 409 from DELETE /products/bulk and /products/clear-all: a unique violation while deleting; nothing was deleted, reload and retry. */
  PRODUCT_DELETE_CONFLICT: "PRODUCT_DELETE_CONFLICT",
  /** 409 from PATCH/DELETE /products/:id: a family still has ACTIVE variants; body carries `variantCount`. Resend with `confirmCascade: true` to deactivate them with it. */
  FAMILY_HAS_ACTIVE_VARIANTS: "FAMILY_HAS_ACTIVE_VARIANTS",
  /** 409 from PATCH /products/:id: a variant cannot be reactivated while its parent family is inactive; reactivate the family first. */
  VARIANT_PARENT_INACTIVE: "VARIANT_PARENT_INACTIVE",
  /** `skipped[].code` of DELETE /products/bulk and /products/clear-all: the product has active (undelivered) order items, so it was not deleted. */
  PRODUCT_HAS_ACTIVE_ORDER_ITEMS: "PRODUCT_HAS_ACTIVE_ORDER_ITEMS",
  CODES_CHANGED: "CODES_CHANGED",
  CATALOG_TOO_LARGE_FOR_CLEAR_ALL: "CATALOG_TOO_LARGE_FOR_CLEAR_ALL",
  RECIPE_IMMUTABLE: "RECIPE_IMMUTABLE",
  RECIPE_CATEGORY_LOCKED: "RECIPE_CATEGORY_LOCKED",
  RECIPE_FAMILY_LOCKED: "RECIPE_FAMILY_LOCKED",
  RECIPE_ACTIVE_CONFLICT: "RECIPE_ACTIVE_CONFLICT",
  RECIPE_VERSION_CONFLICT: "RECIPE_VERSION_CONFLICT",
  RECIPE_INVALID: "RECIPE_INVALID",
  FAMILY_PRICE_AUTHORITY: "FAMILY_PRICE_AUTHORITY",
  FAMILY_COPY_PRICE_REQUIRED: "FAMILY_COPY_PRICE_REQUIRED",
  FIXED_WHOLE_BOXES: "FIXED_WHOLE_BOXES",
  COMPOSED_UNIT_LINE: "COMPOSED_UNIT_LINE",
  RECIPE_PACK_MISMATCH: "RECIPE_PACK_MISMATCH",
  COMPONENT_SUM_MISMATCH: "COMPONENT_SUM_MISMATCH",
  COMPOSITION_CORRUPT: "COMPOSITION_CORRUPT",
  COMPOSED_LINE_EDIT: "COMPOSED_LINE_EDIT",
  INVENTORY_SETTING_INVALID: "INVENTORY_SETTING_INVALID",
  STAFF_CC_INVALID: "STAFF_CC_INVALID",
  TENANT_CONTEXT_REQUIRED: "TENANT_CONTEXT_REQUIRED",
  SETTING_PLATFORM_ONLY: "SETTING_PLATFORM_ONLY",
  CREDIT_NOTE_VOID_NOT_EDITABLE: "CREDIT_NOTE_VOID_NOT_EDITABLE",
  CREDIT_NOTE_RETURN_BACKED: "CREDIT_NOTE_RETURN_BACKED",
  CREDIT_NOTE_CREDIT_CONSUMED: "CREDIT_NOTE_CREDIT_CONSUMED",
  CREDIT_NOTE_OVER_HEADROOM: "CREDIT_NOTE_OVER_HEADROOM",
  RETURN_REFUND_OVER_LINE_HEADROOM: "RETURN_REFUND_OVER_LINE_HEADROOM",
  RETURN_REFUND_BASIS_CHANGED: "RETURN_REFUND_BASIS_CHANGED",
  RETURN_MIXED_UNIT_PRODUCT: "RETURN_MIXED_UNIT_PRODUCT",
  CREDIT_NOTE_SOURCE_GONE: "CREDIT_NOTE_SOURCE_GONE",
  CREDIT_NOTE_NO_SOURCE_CAP: "CREDIT_NOTE_NO_SOURCE_CAP",
  CREDIT_NOTE_CHANGED_CONCURRENTLY: "CREDIT_NOTE_CHANGED_CONCURRENTLY",
  CREDIT_NOTE_KEY_REUSED: "CREDIT_NOTE_KEY_REUSED",
  CREDIT_NOTE_KEY_REQUIRED: "CREDIT_NOTE_KEY_REQUIRED",
  CREDIT_NOTE_EXPIRY_PAST: "CREDIT_NOTE_EXPIRY_PAST",
  CREDIT_NOTE_EXPIRY_NOT_EDITABLE: "CREDIT_NOTE_EXPIRY_NOT_EDITABLE",
  CREDIT_NOTE_LINES_REQUIRED: "CREDIT_NOTE_LINES_REQUIRED",
  CREDIT_NOTE_LINE_INVALID: "CREDIT_NOTE_LINE_INVALID",
  CREDIT_NOTE_UNAVAILABLE: "CREDIT_NOTE_UNAVAILABLE",
  CREDIT_NOTE_NOT_APPLICABLE: "CREDIT_NOTE_NOT_APPLICABLE",
  CREDIT_NOTE_EXPIRED: "CREDIT_NOTE_EXPIRED",
  CREDIT_NOTE_CUSTOMER_MISMATCH: "CREDIT_NOTE_CUSTOMER_MISMATCH",
  CREDIT_NOTE_INVOICE_NOT_APPLICABLE: "CREDIT_NOTE_INVOICE_NOT_APPLICABLE",
  CREDIT_NOTE_NOTHING_TO_APPLY: "CREDIT_NOTE_NOTHING_TO_APPLY",
  CUSTOMER_EMAIL_OR_USERNAME_TAKEN: "CUSTOMER_EMAIL_OR_USERNAME_TAKEN",
  CUSTOMER_SALES_AGENT_UNKNOWN: "CUSTOMER_SALES_AGENT_UNKNOWN",
  CUSTOMER_NUMBER_TAKEN: "CUSTOMER_NUMBER_TAKEN",
  CUSTOMER_NOT_LINKED: "CUSTOMER_NOT_LINKED",
  BILL_STATE_CHANGED: "BILL_STATE_CHANGED",
  BILL_VOID: "BILL_VOID",
  RETURN_NOTHING_BILLED: "RETURN_NOTHING_BILLED",
  /** Amendment 2 (IF-1S), POST /returns/:id/refund 400: never invoiced, and earlier refunds already cover these items. */
  RETURN_ALREADY_REFUNDED: "RETURN_ALREADY_REFUNDED",
  /** SA-1042 B9b, POST /returns 400: the item names an order line that is not on this order, is CANCELLED, or is another product. */
  RETURN_LINE_NOT_ON_ORDER: "RETURN_LINE_NOT_ON_ORDER",
  /** SA-1042 B9b, POST /returns 400: a line item mixes `qty` with `boxes`/`pieces`, or splits a line that is not split. */
  RETURN_LINE_COUNT_SHAPE: "RETURN_LINE_COUNT_SHAPE",
  /** SA-1042 B9b, POST /returns 400: one product has both line items and pooled items in one payload. */
  RETURN_LINE_MIXED_WITH_POOLED: "RETURN_LINE_MIXED_WITH_POOLED",
  /** B1531, POST /returns 409: a driver's return of a product whose pack no evidence proves, on an order whose stock was booked out. */
  RETURN_BASIS_UNRESOLVED: "RETURN_BASIS_UNRESOLVED",
  /** B1531b, POST /returns 409: a pooled item of a product with no live line must say `unit: "PIECES"`; `unit` on any other is refused. */
  RETURN_UNIT_REQUIRED: "RETURN_UNIT_REQUIRED",
  /** B1531b, POST /returns 409: part of a product with no live line was billed on an invoice; it goes back on a credit note. */
  RETURN_DROPPED_PART_BILLED: "RETURN_DROPPED_PART_BILLED",
  /** B1531b, POST /returns 400: the item names a CANCELLED line of a product with no live line; return it pooled, in pieces. */
  RETURN_LINE_REMOVED: "RETURN_LINE_REMOVED",
  INVOICE_CHANGED_CONCURRENTLY: "INVOICE_CHANGED_CONCURRENTLY",
  LABEL_NAME_TAKEN: "LABEL_NAME_TAKEN",
  LABEL_CHANGE_IN_PROGRESS: "LABEL_CHANGE_IN_PROGRESS",
  PRODUCT_CHAIN_UNREADABLE: "PRODUCT_CHAIN_UNREADABLE",
  PRODUCT_CHANGED_CONCURRENTLY: "PRODUCT_CHANGED_CONCURRENTLY",
  INVOICE_TAX_STATE_STALE: "INVOICE_TAX_STATE_STALE",
  INVOICE_TOTAL_BELOW_PAID: "INVOICE_TOTAL_BELOW_PAID",
  PRICE_ADJUSTMENT_PARTIAL: "PRICE_ADJUSTMENT_PARTIAL",
  PRICE_ADJUSTMENT_OVERPAYS: "PRICE_ADJUSTMENT_OVERPAYS",
  PRICE_ADJUSTMENT_REFUSED: "PRICE_ADJUSTMENT_REFUSED",
  TEXT_CELL_FORMULA_LEAD: "TEXT_CELL_FORMULA_LEAD",
  PLAN_GATE: "PLAN_GATE",
  PLAN_GATE_UNAVAILABLE: "PLAN_GATE_UNAVAILABLE",
  READ_ONLY: "READ_ONLY",
  SELLER_UNAVAILABLE: "SELLER_UNAVAILABLE",
  BILLING_PORTAL_UNAVAILABLE: "BILLING_PORTAL_UNAVAILABLE",
  INSUFFICIENT_STOCK: "INSUFFICIENT_STOCK",
  INLINE_RETURN_ORDER_NOT_FOUND: "INLINE_RETURN_ORDER_NOT_FOUND",
  INLINE_RETURN_ORDER_CUSTOMER_MISMATCH: "INLINE_RETURN_ORDER_CUSTOMER_MISMATCH",
  INLINE_RETURN_ORDER_CANCELLED: "INLINE_RETURN_ORDER_CANCELLED",
  INLINE_RETURN_KEY_CONFLICT: "INLINE_RETURN_KEY_CONFLICT",
  INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS: "INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS",
  INLINE_RETURN_KEY_TAKEN: "INLINE_RETURN_KEY_TAKEN",
  INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED: "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED",
  INLINE_RETURN_PRIOR_BASIS_UNKNOWN: "INLINE_RETURN_PRIOR_BASIS_UNKNOWN",
  INLINE_RETURN_PACK_CONFLICT: "INLINE_RETURN_PACK_CONFLICT",
  INLINE_RETURN_PACK_UNKNOWN: "INLINE_RETURN_PACK_UNKNOWN",
  INLINE_RETURN_USE_INLINE_ENDPOINTS: "INLINE_RETURN_USE_INLINE_ENDPOINTS",
  INLINE_RETURN_PREVIEW_NOT_ALLOWED: "INLINE_RETURN_PREVIEW_NOT_ALLOWED",
  /** W-2258 (B765): the credit-issue link lost a race with another writer; nothing was written, retry with the same key. 409. */
  INLINE_RETURN_STATE_RACE_RETRY: "INLINE_RETURN_STATE_RACE_RETRY",
  /** SA-740: a walk-in return names the sale it is from (the quote requires it; the capture defaults to the carrying order). 400. */
  SOURCE_SALE_REQUIRED: "SOURCE_SALE_REQUIRED",
  /** SA-740: the named source sale is not this customer's counter sale or delivered order in this tenant (or is cancelled). 400. */
  SOURCE_SALE_INVALID: "SOURCE_SALE_INVALID",
  /** SA-740: a walk-in return of more than the source sale had left to return; never priced as an unreferenced chunk. 409. */
  RETURN_EXCEEDS_SALE: "RETURN_EXCEEDS_SALE",
  UNIT_AWARE_LINE: "UNIT_AWARE_LINE",
  MERGE_PACK_MISMATCH: "MERGE_PACK_MISMATCH",
  ORDER_CHANGED_DURING_EDIT: "ORDER_CHANGED_DURING_EDIT",
  /** W-3736: 400 from POST /orders/sell `asDraft` with a return on it; nothing written. */
  SALE_DRAFT_HAS_RETURN: "SALE_DRAFT_HAS_RETURN",
  /** W-2627: 409 from POST /invoices/:id/issue-sale: not a saved invoice-first draft; nothing written or sent. */
  INVOICE_ISSUE_NOT_AVAILABLE: "INVOICE_ISSUE_NOT_AVAILABLE",
  ORDER_EDIT_NEEDS_LINE_IDS: "ORDER_EDIT_NEEDS_LINE_IDS",
  ORDER_EDIT_DELIVERED_LINES: "ORDER_EDIT_DELIVERED_LINES",
  /** SA-1161: a CUSTOMER edit carrying a field outside the buyer edit lists. 400, buyer-safe text, nothing written. */
  BUYER_EDIT_INPUT_NOT_ALLOWED: "BUYER_EDIT_INPUT_NOT_ALLOWED",
  /** SA-1144: a pre-delivery edit of an order whose invoice holds payments or is closed (PAID, PARTIAL, WRITTEN_OFF). 400. */
  ORDER_EDIT_INVOICE_HAS_PAYMENTS: "ORDER_EDIT_INVOICE_HAS_PAYMENTS",
  /** B1372 N2 (SA-1177 A2 K3): a staff items edit would turn a SENT / VIEWED / OVERDUE invoice back into a draft and the request did not confirm it (`ackSentRevert`). 409 naming `invoiceNumbers`, nothing written. */
  ORDER_EDIT_REVERTS_SENT_INVOICE: "ORDER_EDIT_REVERTS_SENT_INVOICE",
  /** B692: a manual PARTIALLY_DELIVERED names what was delivered per line (or the order already has delivery data). 409. */
  ORDER_PD_NEEDS_QUANTITIES: "ORDER_PD_NEEDS_QUANTITIES",
  /** B692: a delivered / partly-delivered order whose delivery quantities were never recorded is not cancelled blind. 409. */
  ORDER_DELIVERY_QUANTITIES_MISSING: "ORDER_DELIVERY_QUANTITIES_MISSING",
  /** Row 585 (SA-814): a hard delete of an order with any delivered unit is refused (it would destroy the invoices and delivery evidence of goods the customer holds). 409. */
  ORDER_DELETE_HAS_DELIVERED: "ORDER_DELETE_HAS_DELIVERED",
  ORDER_BILLING_CHANGED: "ORDER_BILLING_CHANGED",
  /** B693 (SA-839): unvoid refused because the invoice's order is CANCELLED; nothing is written. 409. */
  UNVOID_ORDER_CANCELLED: "UNVOID_ORDER_CANCELLED",
  ORDER_EDIT_WOULD_OVERPAY: "ORDER_EDIT_WOULD_OVERPAY",
  /** B1595: an order edit cut an invoice line below what a live credit note or return already took. 409. */
  ORDER_EDIT_BELOW_CREDIT: "ORDER_EDIT_BELOW_CREDIT",
  // W-3627: a discount typed on a saved order that it can't take (400, 409); `body.message` is plain words, nothing written.
  ORDER_DISCOUNT_REFUSED: "ORDER_DISCOUNT_REFUSED",
  ORDER_EDIT_EMPTIES_INVOICE: "ORDER_EDIT_EMPTIES_INVOICE",
  ORDER_EDIT_EMPTIES_ONE_INVOICE: "ORDER_EDIT_EMPTIES_ONE_INVOICE",
  ORDER_DELIVERED_ALL_INVOICED: "ORDER_DELIVERED_ALL_INVOICED",
  FULFIL_METHOD_NOT_OFFERED: "FULFIL_METHOD_NOT_OFFERED",
  ORDER_WITH_CARRIER_NO_CANCEL: "ORDER_WITH_CARRIER_NO_CANCEL",
  ORDER_WITH_CARRIER_NO_REDUCE: "ORDER_WITH_CARRIER_NO_REDUCE",
  ORDER_WITH_CARRIER_NO_ADD: "ORDER_WITH_CARRIER_NO_ADD",
  INVOICE_WITH_CARRIER_NO_LINE_CHANGE: "INVOICE_WITH_CARRIER_NO_LINE_CHANGE",
  ORDER_WITH_CARRIER_NO_CHANGE_REQUEST: "ORDER_WITH_CARRIER_NO_CHANGE_REQUEST",
  CONCURRENT_UPDATE: "CONCURRENT_UPDATE",
  MERGE_IN_PROGRESS: "MERGE_IN_PROGRESS",
  MERGE_ALREADY_DECIDED: "MERGE_ALREADY_DECIDED",
  LOCK_UNAVAILABLE: "LOCK_UNAVAILABLE",
  // SA-767 L-2.2: a durable stock count is being committed (batch by batch); a second commit, a line edit or a
  // discard is refused until the last batch lands. 409, nothing was changed, retry is safe.
  STOCK_COUNT_COMMITTING: "STOCK_COUNT_COMMITTING",
  // SA-999 (row 562 S1): a stock count whose batched seed has not stamped its completion (still running, or the
  // process died mid-seed) cannot be committed. 409, nothing was written; retry is safe once the seed finishes.
  STOCK_COUNT_SEEDING: "STOCK_COUNT_SEEDING",
  // SA-767 r-note 5 SA-3: one OPEN count per product. Adding a product to a count (or committing one) is refused
  // while another OPEN / REVIEW count already has a line for it. 409, nothing was changed.
  PRODUCT_IN_OPEN_COUNT: "PRODUCT_IN_OPEN_COUNT",
  // B640 (row 562): a free-text stock reference may not start with a head the stock-count commits key their
  // idempotency on (STOCK_COUNT-). 400, nothing was written.
  STOCK_REFERENCE_RESERVED: "STOCK_REFERENCE_RESERVED",
  // SA-990 (row 562): the legacy one-shot count was sent a sessionId that already names a saved stock count.
  // 409, nothing was written.
  STOCK_COUNT_ID_TAKEN: "STOCK_COUNT_ID_TAKEN",
  // Row 562 S2a (stock reset preview): "All products" is account-admin only (owner 2026-10-15 Q1). 403, nothing read.
  RESET_ALL_ADMIN_ONLY: "RESET_ALL_ADMIN_ONLY",
  // Row 562 S2a: the scope holds more products than one reset may change (25,000); reset by category. 400.
  RESET_TOO_MANY_PRODUCTS: "RESET_TOO_MANY_PRODUCTS",
  // Row 562 S2a: a chosen product id is not a product of this business. 400, nothing read.
  RESET_UNKNOWN_PRODUCTS: "RESET_UNKNOWN_PRODUCTS",
  // Row 562 S2b: a marked reset count is changed through a door that is not the reset's own (amend, line edit, discard,
  // routed commit). 409, nothing was written.
  RESET_COUNT_LOCKED: "RESET_COUNT_LOCKED",
  // Row 562 S2b: the request id names a count that is not this exact reset (another body, an ordinary count, another
  // business, or a discarded session; `nothingChanged` says whether any stock moved). 409.
  RESET_REQUEST_ID_TAKEN: "RESET_REQUEST_ID_TAKEN",
  // Row 562 S2b: this reset is still running (a second tab or a quick retry). 409 with the `sessionId`.
  RESET_IN_PROGRESS: "RESET_IN_PROGRESS",
  // Row 562 S2b: the products the reset would change differ from the preview (a product joined, left or changed). 409,
  // nothing was written; preview again.
  RESET_SCOPE_CHANGED: "RESET_SCOPE_CHANGED",
  // Row 562 S2b: the scope holds no product to reset. 400, nothing was written.
  RESET_NOTHING_TO_CHANGE: "RESET_NOTHING_TO_CHANGE",
  PO_ALREADY_BILLED: "PO_ALREADY_BILLED",
  BILL_EXCEEDS_PO: "BILL_EXCEEDS_PO",
  INVOICE_HAS_UNSPENT_CREDIT: "INVOICE_HAS_UNSPENT_CREDIT",
  // SA-1050 A-1: an invoice with a bad-debt (write-off) history is never deleted — the events are a past period's ledger.
  INVOICE_HAS_WRITE_OFF_HISTORY: "INVOICE_HAS_WRITE_OFF_HISTORY",
  // SA-1050 rule 3: a write-off of an invoice that owes nothing (confirmedBalance <= 0) is refused (master booked a 0).
  WRITE_OFF_NOTHING_DUE: "WRITE_OFF_NOTHING_DUE",
  // SA-1050 rule 3: a replayed write-off. The web treats it as done and refetches (a lost-reply replay).
  INVOICE_ALREADY_WRITTEN_OFF: "INVOICE_ALREADY_WRITTEN_OFF",
  /** 409 (W-1797): a money or status writer met a WRITTEN_OFF invoice. Body `{ code, message, door, invoiceNumber }` (+ `amount` where the staff may confirm with `ackWriteOffGrow: true`); `message` is the door's sentence. Nothing was written. */
  INVOICE_WRITTEN_OFF_LOCKED: "INVOICE_WRITTEN_OFF_LOCKED",
  /** 409 (W-1903): DELETE /invoices/:id on an invoice that bills a returned-check fee. The fee invoice is voided, never deleted: its payment links to it. Nothing written. */
  NSF_FEE_INVOICE_LINKED: "NSF_FEE_INVOICE_LINKED",
  INVOICE_HAS_CASH_REFUND: "INVOICE_HAS_CASH_REFUND",
  // Order cancel refused: part of the order was refunded in cash (the invoice void keeps INVOICE_HAS_CASH_REFUND).
  ORDER_HAS_CASH_REFUND: "ORDER_HAS_CASH_REFUND",
  // B1664: a void (and an order cancel, which voids its invoices) is refused when it would cut the credit memo of a live
  // return. The 409 body carries `returnId`; the way out is the return undo (B1660), then the void.
  INVOICE_HAS_LIVE_RETURN_CREDIT: "INVOICE_HAS_LIVE_RETURN_CREDIT",
  HANDOFF_CODE_INVALID: "HANDOFF_CODE_INVALID",
  CHANGE_REQUEST_ALREADY_RESOLVED: "CHANGE_REQUEST_ALREADY_RESOLVED",
  CHANGE_REQUEST_PACK_CHANGED: "CHANGE_REQUEST_PACK_CHANGED",
  CHANGE_WINDOW_CLOSED: "CHANGE_WINDOW_CLOSED",
  EDIT_WINDOW_OPEN: "EDIT_WINDOW_OPEN",
  INVALID_LINE_SPLIT: "INVALID_LINE_SPLIT",
  INVALID_RESOLUTION_FOR_TYPE: "INVALID_RESOLUTION_FOR_TYPE",
  LINE_PACK_UNDERIVABLE: "LINE_PACK_UNDERIVABLE",
  /** SA-1097: an order edit that would re-price a stored split line whose own pack can't be read (409). */
  STORED_LINE_PACK_UNREADABLE: "STORED_LINE_PACK_UNREADABLE",
  LINE_ALREADY_DELIVERED: "LINE_ALREADY_DELIVERED",
  /** SA-1101 (B785): a stop close left out a line that still had something to deliver (400, nothing written). */
  STOP_DELIVERY_LINES_MISSING: "STOP_DELIVERY_LINES_MISSING",
  /**
   * W-871 (SA-948): a replace (staff replace-all, a driver's full-list save) on a post-delivery order is refused
   * before any write; re-created lines would lose the invoice's provenance. Change the lines one at a time. 409.
   */
  LINES_REPLACE_AFTER_DELIVERY: "LINES_REPLACE_AFTER_DELIVERY",
  /**
   * W-861 (SA-944): a walk-in sale with a live payment on its invoice cannot be edited (the shared Walk-in customer
   * cannot owe). Ring up added items as a new sale, or take items back with a Return. 409, nothing written.
   */
  WALK_IN_SALE_PAID: "WALK_IN_SALE_PAID",
  ORDER_BELOW_RETURN_CREDIT: "ORDER_BELOW_RETURN_CREDIT",
  CREDIT_LIMIT_EXCEEDED: "CREDIT_LIMIT_EXCEEDED",
  /** W-1963: the same credit refusal told to a reader who may not see the figures (no limit, no exposure; 409). */
  CREDIT_LIMIT_REFUSED: "CREDIT_LIMIT_REFUSED",
  /** W-1963: a write of the credit limit mode `block` is refused until every place that extends credit is judged (409). */
  CREDIT_BLOCK_NOT_READY: "CREDIT_BLOCK_NOT_READY",
  MERGE_CHOICE_REQUIRED: "MERGE_CHOICE_REQUIRED",
  ORDER_MERGE_DISCOUNTED: "ORDER_MERGE_DISCOUNTED",
  SOURCE_LINE_AMBIGUOUS: "SOURCE_LINE_AMBIGUOUS",
  SOURCE_LINE_INVALID: "SOURCE_LINE_INVALID",
  UNIT_AWARE_LINE_UNVERIFIABLE: "UNIT_AWARE_LINE_UNVERIFIABLE",
  UNIT_NOT_OFFERED: "UNIT_NOT_OFFERED",
  FEATURE_MODE: "FEATURE_MODE",
  RUN_ALREADY_SETTLED: "RUN_ALREADY_SETTLED",
  RUN_COUNT_TOO_LARGE: "RUN_COUNT_TOO_LARGE",
  RUN_HAS_STOPS_LEFT: "RUN_HAS_STOPS_LEFT",
  RUN_VARIANCE_REASON_REQUIRED: "RUN_VARIANCE_REASON_REQUIRED",
  STOP_ALREADY_COMPLETED: "STOP_ALREADY_COMPLETED",
  STOP_SKIPPED: "STOP_SKIPPED",
  STOP_REOPENED: "STOP_REOPENED",
  SELLING_RESTRICTED: "SELLING_RESTRICTED",
  SELLING_RESTRICTIONS_NOT_READY: "SELLING_RESTRICTIONS_NOT_READY",
  RULE_NOT_EDITABLE: "RULE_NOT_EDITABLE",
  RULE_ADMIN_ONLY: "RULE_ADMIN_ONLY",
  RULE_TARGETS_NOT_FOUND: "RULE_TARGETS_NOT_FOUND",
  RULE_NEEDS_A_TARGET: "RULE_NEEDS_A_TARGET",
  RULE_TARGET_LIMIT: "RULE_TARGET_LIMIT",
  RULE_STALE: "RULE_STALE",
  RULE_IMPACT_CHANGED: "RULE_IMPACT_CHANGED",
  RULE_END_USE_LIFT: "RULE_END_USE_LIFT",
  // Row 510: a staff write that needs an override reason (409), and a reason outside 3..200 after trim (400).
  RESTRICTION_WARNING: "RESTRICTION_WARNING",
  RESTRICTION_OVERRIDE_REASON_INVALID: "RESTRICTION_OVERRIDE_REASON_INVALID",
  PO_LINK_CONFLICT: "PO_LINK_CONFLICT",
  SCAN_ALREADY_POSTED: "SCAN_ALREADY_POSTED",
  PO_LINK_BROKEN: "PO_LINK_BROKEN",
  BILL_NEEDS_A_LINE: "BILL_NEEDS_A_LINE",
  SPLIT_LINE_LOCKED: "SPLIT_LINE_LOCKED",
  RECEIVE_PARTIAL_UNIT: "RECEIVE_PARTIAL_UNIT",
  LOT_QTY_NOT_WHOLE: "LOT_QTY_NOT_WHOLE",
  BILL_LINE_UNIT_RECEIVED: "BILL_LINE_UNIT_RECEIVED",
  BILL_LINE_LOT_ON_EDIT: "BILL_LINE_LOT_ON_EDIT",
  BILL_NOT_EDITABLE: "BILL_NOT_EDITABLE",
  BILL_PO_SUPPLIER_LOCKED: "BILL_PO_SUPPLIER_LOCKED",
  BILL_NEVER_RECEIVED: "BILL_NEVER_RECEIVED",
  // W-1504 PR-6 R15: an issued invoice / a posted bill is voided, never deleted.
  INVOICE_ISSUED_USE_VOID: "INVOICE_ISSUED_USE_VOID",
  BILL_POSTED_USE_VOID: "BILL_POSTED_USE_VOID",
  BILL_TAX_UNKNOWN: "BILL_TAX_UNKNOWN",
  RECEIVE_EXCEEDS_OUTSTANDING: "RECEIVE_EXCEEDS_OUTSTANDING",
  AI_KEY_INVALID: "AI_KEY_INVALID",
  AI_SCAN_REJECTED: "AI_SCAN_REJECTED",
  AI_UNAVAILABLE: "AI_UNAVAILABLE",
  AI_PARSE_FAILED: "AI_PARSE_FAILED",
  /** SA-1035: PATCH /platform-admin/ai-config, 400: a model id that is not on the AI_MODELS list. */
  AI_MODEL_UNKNOWN: "AI_MODEL_UNKNOWN",
  /** SA-1102 B1: 403, a business has used this month's AI allowance on RouteFlow's key (or the cap is 0). */
  AI_MONTHLY_CAP_REACHED: "AI_MONTHLY_CAP_REACHED",
  /** SA-1102: a SystemConfigService read or write ran with no business in context (a RouteFlow bug, 500). */
  SYSTEM_CONFIG_TENANT_REQUIRED: "SYSTEM_CONFIG_TENANT_REQUIRED",
  INSUFFICIENT_UNASSIGNED: "INSUFFICIENT_UNASSIGNED",
  PO_LOT_PARTIALLY_CONSUMED: "PO_LOT_PARTIALLY_CONSUMED",
  PO_HAS_LINKED_BILL: "PO_HAS_LINKED_BILL",
  /**
   * 409 from POST /inventory/purchase-orders (SA-1222): the body's `draftId` names a Create PO builder draft that is already gone (turned into a PO by
   * another tab, or deleted). Raised before any PO row is written. The client shows "This draft was already turned into a PO or deleted. Check your POs."
   */
  PO_DRAFT_GONE: "PO_DRAFT_GONE",
  INVENTORY_LEDGER_GAP: "INVENTORY_LEDGER_GAP",
  /** W-1483 P3 (SA-1540 §3.3): a replay reached a LANDED_COST row at stock <= 0; refused, nothing written. */
  LANDED_COST_UNPLACEABLE: "LANDED_COST_UNPLACEABLE",
  /** W-1483 P4b-2 (SA-1540 A3 D4): a PO edit or bill reversal while a charge on the PO is posted to stock. "Void the charge first." */
  PO_HAS_POSTED_CHARGES: "PO_HAS_POSTED_CHARGES",
  /** B297 PR5: a money-bearing edit to a line whose regulated SALE rows sit in a LOCKED filing period. */
  FILED_PERIOD_LOCKED: "FILED_PERIOD_LOCKED",
  /** B297 PR5: the last-line ledger guard: a row would be booked into a LOCKED filing's period. */
  LEDGER_PERIOD_LOCKED: "LEDGER_PERIOD_LOCKED",
  /** B297 PR5: the lock endpoint's refusals. */
  FILING_NOT_LOCKABLE: "FILING_NOT_LOCKABLE",
  FILING_ALREADY_LOCKED: "FILING_ALREADY_LOCKED",
  FILING_PERIOD_RUNNING: "FILING_PERIOD_RUNNING",
  /** SA-995: the lock found the filing's figures differ from what the ledger gives now; regenerate, check, lock. */
  FILING_STALE: "FILING_STALE",
  FILING_LOCK_NOT_READY: "FILING_LOCK_NOT_READY",
  // 409 body: productId, period (the filed period's label) and filedFor ("Tobacco" or the tracked category's name, W-755).
  STOCK_DATE_IN_FILED_PERIOD: "STOCK_DATE_IN_FILED_PERIOD",
  COUNT_FRACTIONAL_PACK: "COUNT_FRACTIONAL_PACK",
  // SA-828a: two parts of one count name the same unit (at most one part per ladder level).
  COUNT_DUPLICATE_UNIT: "COUNT_DUPLICATE_UNIT",
  // 683 (SA-896): DELETE /settings/financial-data refused while the tenant holds regulated records.
  FINANCIAL_WIPE_BLOCKED_REGULATED: "FINANCIAL_WIPE_BLOCKED_REGULATED",
  ALLOCATIONS_EXCEED_PAYMENT: "ALLOCATIONS_EXCEED_PAYMENT",
  /**
   * 409 from POST /invoices/payments/record and the buyer payment settle/approve paths (W-1471 A2, SA-1549): an
   * allocation was made against a balance that has moved. Body `{ changed: [{ invoiceId, invoiceNumber, seenBalance,
   * balance }] }` with each changed invoice's fresh balance. Nothing is written; refresh the figures and save again.
   */
  ALLOCATION_BALANCE_CHANGED: "ALLOCATION_BALANCE_CHANGED",
  /** 409 from POST /invoices/payments/record (W-1503 A3): the open invoices changed since the preview. Body `{ plan }` is the fresh preview; redraw and save again. */
  ALLOCATION_PLAN_CHANGED: "ALLOCATION_PLAN_CHANGED",
  /** 403 from POST /invoices/payments/record (W-1503 A3): a split that is not oldest first, by a person without SPLIT_PAYMENT_BY_HAND. */
  HAND_ALLOCATION_NOT_ALLOWED: "HAND_ALLOCATION_NOT_ALLOWED",
  /** 400 from the staff payment writers (W-1474 R2): for a CHECK the check number is the reference; a different reference in the same body is refused. */
  CHECK_REFERENCE_MISMATCH: "CHECK_REFERENCE_MISMATCH",
  INVOICE_CHANGED_DURING_EDIT: "INVOICE_CHANGED_DURING_EDIT",
  EMAIL_NOT_CONFIGURED: "EMAIL_NOT_CONFIGURED",
  /** W-1286 (SA-1202 C28): an invoice email has no routable recipient (none on file, or an import sentinel). Read the code, never the message. */
  INVOICE_RECIPIENT_MISSING: "INVOICE_RECIPIENT_MISSING",
  /** W-1477 S3a: a purchase order email has no routable recipient (none on the supplier, none entered). */
  PO_SUPPLIER_EMAIL_MISSING: "PO_SUPPLIER_EMAIL_MISSING",
  /** W-1477 S3b (R-610): the PO email was delivered but its status did not move (503); a retry flips it without emailing again. */
  PO_SENT_STATUS_PENDING: "PO_SENT_STATUS_PENDING",
  /** B1549: the PO is being emailed right now (409); a second send, a cancel that waited out its lock, or an edit is refused. */
  PO_SEND_IN_PROGRESS: "PO_SEND_IN_PROGRESS",
  /** W-3664: the invoice email was delivered but the invoice did not follow (503); its message says what to do next. */
  INVOICE_SENT_STATUS_PENDING: "INVOICE_SENT_STATUS_PENDING",
  EMAIL_SEND_FAILED: "EMAIL_SEND_FAILED",
  /** #2088: the same invoice was emailed too many times in a short window (429). */
  EMAIL_SEND_THROTTLED: "EMAIL_SEND_THROTTLED",
  // W-2549: an order-linked DRAFT can't be sent or edited until its order is delivered (the `sendLocked` reason).
  INVOICE_SENDS_AFTER_DELIVERY: "INVOICE_SENDS_AFTER_DELIVERY",
  // W-2474: emailing an estimate. Nothing was emailed for the first, second and fifth; the third and fourth say what the customer holds.
  ESTIMATE_ALREADY_SENT: "ESTIMATE_ALREADY_SENT",
  ESTIMATE_CHANGED: "ESTIMATE_CHANGED",
  ESTIMATE_CHANGED_WHILE_EMAILING: "ESTIMATE_CHANGED_WHILE_EMAILING",
  ESTIMATE_CLOSED_WHILE_EMAILING: "ESTIMATE_CLOSED_WHILE_EMAILING",
  ESTIMATE_EMAIL_DATE_INVALID: "ESTIMATE_EMAIL_DATE_INVALID",
  ESTIMATE_NOT_EMAILABLE: "ESTIMATE_NOT_EMAILABLE",
  ESTIMATE_NEEDS_REPRICE: "ESTIMATE_NEEDS_REPRICE",
  // W-2474: another send of this estimate is in flight (409); nothing was emailed by the refused one.
  ESTIMATE_SEND_IN_PROGRESS: "ESTIMATE_SEND_IN_PROGRESS",
  // W-3658: another send of this credit memo is in flight (409); nothing was emailed by the refused one.
  CREDIT_MEMO_SEND_IN_PROGRESS: "CREDIT_MEMO_SEND_IN_PROGRESS",
  // Row 466: create-and-send committed the invoice, then the send step threw a non-HTTP error. The body carries `invoiceId`.
  INVOICE_SEND_AFTER_CREATE_FAILED: "INVOICE_SEND_AFTER_CREATE_FAILED",
  // Row 466: createSale committed the order, then its invoice step threw. The body carries `orderId`.
  SALE_INVOICE_CREATE_FAILED: "SALE_INVOICE_CREATE_FAILED",
  ADDON_DEFAULT_GRANTED: "ADDON_DEFAULT_GRANTED",
  EXPIRES_AT_MUST_BE_FUTURE: "EXPIRES_AT_MUST_BE_FUTURE",
  FEATURE_KEY_UNKNOWN: "FEATURE_KEY_UNKNOWN",
  FEATURE_NOT_OVERRIDABLE: "FEATURE_NOT_OVERRIDABLE",
  FEATURE_MODE_REQUIRES: "FEATURE_MODE_REQUIRES",
  // W-2545 R1: a new save of a choice whose registry row says it is not ready.
  FEATURE_NOT_READY: "FEATURE_NOT_READY",
  FEATURE_REQUIRES_UNMET: "FEATURE_REQUIRES_UNMET",
  // W-1954 A1c: a free grant of a feature the plan lacks needs an end choice (a date, or null for no end).
  END_DATE_REQUIRED: "END_DATE_REQUIRED",
  // W-1954 A1c: a DENY on a feature a charged extra serves would leave the extra billed.
  EXTRA_STILL_BILLED: "EXTRA_STILL_BILLED",
  // WP11: the saved set was read against an older state (another change landed since the page loaded).
  FEATURE_INPUTS_CHANGED: "FEATURE_INPUTS_CHANGED",
  // WP11: a change set cannot be undone (something changed since, already undone, or not an undoable row).
  FEATURE_CHANGE_NOT_UNDOABLE: "FEATURE_CHANGE_NOT_UNDOABLE",
  PLAN_CHANGED_DURING_SUBSCRIBE: "PLAN_CHANGED_DURING_SUBSCRIBE",
  ADDON_ANNUAL_NOT_SUPPORTED: "ADDON_ANNUAL_NOT_SUPPORTED",
  ADDON_INCLUDED_IN_PLAN: "ADDON_INCLUDED_IN_PLAN",
  ADDON_ALREADY_INCLUDED: "ADDON_ALREADY_INCLUDED",
  ADDON_CATALOG_INVALID: "ADDON_CATALOG_INVALID",
  ADDON_BILLING_PENDING_CHECKOUT: "ADDON_BILLING_PENDING_CHECKOUT",
  ADDON_COMP_MANAGED_BY_SUPPORT: "ADDON_COMP_MANAGED_BY_SUPPORT",
  ADDON_QUANTITY_CHANGED: "ADDON_QUANTITY_CHANGED",
  ADDON_QUANTITY_NOT_INCREASED: "ADDON_QUANTITY_NOT_INCREASED",
  ADDON_NOT_STACKABLE: "ADDON_NOT_STACKABLE",
  ADDON_RAISE_UNBILLED_ROW: "ADDON_RAISE_UNBILLED_ROW",
  ADDON_CHECKOUT_ITEM_UNREADABLE: "ADDON_CHECKOUT_ITEM_UNREADABLE",
  ADDON_CHECKOUT_ITEM_MISSING: "ADDON_CHECKOUT_ITEM_MISSING",
  ADDON_UNCOMP_STRIPE_UNAVAILABLE: "ADDON_UNCOMP_STRIPE_UNAVAILABLE",
  FEATURES_UNAVAILABLE: "FEATURES_UNAVAILABLE",
  FULFILMENT_MODE_NEEDS_FLEET: "FULFILMENT_MODE_NEEDS_FLEET",
  // Settings -> Fulfillment (tenant admin toggle): 400 body {field} / 403 flag off / 409 stale (body = a fresh
  // GET /settings/fulfilment) / 409 carrier orders in transit (body {count}).
  FULFILMENT_TENANT_MISMATCH: "FULFILMENT_TENANT_MISMATCH",
  FULFILMENT_SETTING_INVALID: "FULFILMENT_SETTING_INVALID",
  FULFILMENT_SELF_SERVE_OFF: "FULFILMENT_SELF_SERVE_OFF",
  FULFILMENT_SETTINGS_STALE: "FULFILMENT_SETTINGS_STALE",
  FULFILMENT_CARRIER_IN_TRANSIT: "FULFILMENT_CARRIER_IN_TRANSIT",
  /** 409: the invoice switch is being turned on while the business has open orders or repeating invoices; send `acknowledged` to go on (W-2589). */
  INVOICE_SWITCH_OPEN_WORK: "INVOICE_SWITCH_OPEN_WORK",
  BUSINESS_PROFILE_UNKNOWN: "BUSINESS_PROFILE_UNKNOWN",
  BUSINESS_PROFILE_UNAVAILABLE: "BUSINESS_PROFILE_UNAVAILABLE",
  BUSINESS_PROFILE_BILLING_FAILED: "BUSINESS_PROFILE_BILLING_FAILED",
  PRICE_OVERRIDE_STRIPE_AHEAD: "PRICE_OVERRIDE_STRIPE_AHEAD",
  PLAN_CHANGE_STRIPE_AHEAD: "PLAN_CHANGE_STRIPE_AHEAD",
  PLAN_PRICE_INVALID: "PLAN_PRICE_INVALID",
  CHECKOUT_ANNUAL_NOT_SUPPORTED: "CHECKOUT_ANNUAL_NOT_SUPPORTED",
  SUBSCRIBE_YEARLY_PLAN: "SUBSCRIBE_YEARLY_PLAN",
  CHECKOUT_ANCHOR_WINDOW: "CHECKOUT_ANCHOR_WINDOW",
  TENANT_ADMIN_LOCKED: "TENANT_ADMIN_LOCKED",
  TENANT_CANCEL_SUBSCRIPTION_FIRST: "TENANT_CANCEL_SUBSCRIPTION_FIRST",
  STRIPE_NOT_CONFIGURED: "STRIPE_NOT_CONFIGURED",
  STRIPE_ACCOUNT_MISMATCH: "STRIPE_ACCOUNT_MISMATCH",
  STRIPE_SUBSCRIPTION_OWNER_MISMATCH: "STRIPE_SUBSCRIPTION_OWNER_MISMATCH",
  PAYMENT_NOT_DUE: "PAYMENT_NOT_DUE",
  PAY_REQUEST_NOT_POSSIBLE: "PAY_REQUEST_NOT_POSSIBLE",
  PAYMENT_TERMS_CHANGED: "PAYMENT_TERMS_CHANGED",
  CATCHUP_SESSION_OPEN: "CATCHUP_SESSION_OPEN",
  CATCHUP_PENDING: "CATCHUP_PENDING",
  CATCHUP_NOT_ELIGIBLE: "CATCHUP_NOT_ELIGIBLE",
  CATCHUP_NEEDS_RULING: "CATCHUP_NEEDS_RULING",
  CATCHUP_AMOUNT_CHANGED: "CATCHUP_AMOUNT_CHANGED",
  CATCHUP_SUBSCRIPTION: "CATCHUP_SUBSCRIPTION",
  CATCHUP_ADDON_NOT_CARD_BILLABLE: "CATCHUP_ADDON_NOT_CARD_BILLABLE",
  CATCHUP_ADDON_SNAPSHOT_NOT_CATALOG: "CATCHUP_ADDON_SNAPSHOT_NOT_CATALOG",
  CATCHUP_MANUAL_PERIOD_AHEAD: "CATCHUP_MANUAL_PERIOD_AHEAD",
  CATCHUP_NO_BILLABLE_PRICE: "CATCHUP_NO_BILLABLE_PRICE",
  ACTIVATION_CATCHUP_SESSION_OPEN: "ACTIVATION_CATCHUP_SESSION_OPEN",
  EXTERNAL_PAYMENT_USE_CATCHUP: "EXTERNAL_PAYMENT_USE_CATCHUP",
  USE_PLAN_CHANGE: "USE_PLAN_CHANGE",
  CHECKOUT_PAYMENT_PROCESSING: "CHECKOUT_PAYMENT_PROCESSING",
  CHECKOUT_SLOT_UNAVAILABLE: "CHECKOUT_SLOT_UNAVAILABLE",
  CHECKOUT_PAYMENT_IN_PROGRESS: "CHECKOUT_PAYMENT_IN_PROGRESS",
  CHECKOUT_LINK_NOT_EXPIRED: "CHECKOUT_LINK_NOT_EXPIRED",
  LIVE_PAYMENTS_OFF: "LIVE_PAYMENTS_OFF",
  CHOOSE_PLAN_AT_CHECKOUT: "CHOOSE_PLAN_AT_CHECKOUT",
  SELF_SERVE_PLAN_NOT_ALLOWED: "SELF_SERVE_PLAN_NOT_ALLOWED",
  CUSTOM_FEE_PLAN_PICK_REFUSED: "CUSTOM_FEE_PLAN_PICK_REFUSED",
  PLAN_PICK_ASK_FOR_LINK: "PLAN_PICK_ASK_FOR_LINK",
  /** 503 from subscribe / upgrade: the card-first switch could not be read and this pick would make a business with no card ACTIVE. Nothing was written; retry (AUTOPAY-1 PR-G). */
  CARD_FIRST_UNAVAILABLE: "CARD_FIRST_UNAVAILABLE",
  PAYMENT_SERVICE_UNREACHABLE: "PAYMENT_SERVICE_UNREACHABLE",
  PAYMENT_OVERDUE: "PAYMENT_OVERDUE",
  PAYMENT_STATE_UNKNOWN: "PAYMENT_STATE_UNKNOWN",
  SCHEDULED_PRICE_CHANGE_REFUSED: "SCHEDULED_PRICE_CHANGE_REFUSED",
  PROFILE_PLAN_CHANGED: "PROFILE_PLAN_CHANGED",
  HANDOFF_NOT_CONFIGURED: "HANDOFF_NOT_CONFIGURED",
  HANDOFF_ROLE_NOT_ALLOWED: "HANDOFF_ROLE_NOT_ALLOWED",
  REGULATED_AUTH_REQUIRED: "REGULATED_AUTH_REQUIRED",
  WALLET_LOCK_BUSY: "WALLET_LOCK_BUSY",
  /** W-2376: a contact was logged on the customer being merged away mid-merge (customers). 409; a retry succeeds. */
  CUSTOMER_MERGE_CONTACT_RACE: "CUSTOMER_MERGE_CONTACT_RACE",
  /** An advance payment can only be applied to an invoice of its own customer (customers). 400. */
  ADVANCE_CUSTOMER_MISMATCH: "ADVANCE_CUSTOMER_MISMATCH",
  /** B1385: an advance from an unconfirmed (DRAFT/PENDING/VOID) payment cannot be applied (customers). 400. */
  ADVANCE_NOT_AVAILABLE: "ADVANCE_NOT_AVAILABLE",
  /** W-1556: an advance changed between the read and the write (reversed, or drawn below the amount); nothing was applied (customers). 409. */
  ADVANCE_BALANCE_CHANGED: "ADVANCE_BALANCE_CHANGED",
  /** W-1491 P3: a bulk match row would apply less than the preview showed (a draft or pending payment landed); nothing was applied (customers). 409. */
  ADVANCE_APPLY_SHORT: "ADVANCE_APPLY_SHORT",
  /** W-1491 P3: a bulk match row's invoice is in dispute; nothing was applied (customers). 409. */
  MATCH_INVOICE_DISPUTED: "MATCH_INVOICE_DISPUTED",
  /** W-1556: money cannot be returned to a reversed (:REVERSED) advance; nothing was changed (invoices, credit notes). 409. */
  ADVANCE_REVERSED: "ADVANCE_REVERSED",
  /** B1385: a DRAFT payment cannot carry a leftover; it would become spendable credit (invoices). 400. */
  DRAFT_PAYMENT_HAS_EXCESS: "DRAFT_PAYMENT_HAS_EXCESS",
  /** SA-1299 P4 (B1396): money lands only on an issued invoice; 400 from the invoices.service writers and advance apply; the ledger writer (bookkeeping) still takes a DRAFT, B1454, body carries `reason` (DRAFT, VOID or WRITTEN_OFF). Nothing was written (invoices). */
  INVOICE_NOT_PAYABLE: "INVOICE_NOT_PAYABLE",
  /** W-1850 F4: PATCH /invoices/:id or its edit-preview named a customerId other than the stored one; the edit never moves an invoice (use POST /invoices/:id/change-customer). 400. Nothing was written (invoices). */
  INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT: "INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT",
  /** W-1850: POST /invoices/:id/change-customer refused the move; `body.reason` is an `InvoiceCustomerMoveRefusal`, `body.message` one sentence, `body.nextStep` the step to offer. 409 (400 for TARGET_INVALID). Nothing was written (invoices). */
  INVOICE_CUSTOMER_MOVE_REFUSED: "INVOICE_CUSTOMER_MOVE_REFUSED",
  /** W-1954 A3: POST /invoices/:id/change-customer by a tenant user while the business's `invoice_change_customer` switch is off (invoices). 409. SUPER_ADMIN and an exact Undo are exempt. Nothing was written. */
  CHANGE_CUSTOMER_OFF: "CHANGE_CUSTOMER_OFF",
  /** W-1854: a return was started on an order whose customer moved (change-customer) before the return took the order lock. 409. No Return row was written (returns). */
  ORDER_CUSTOMER_CHANGED: "ORDER_CUSTOMER_CHANGED",
  PROMOTION_ZERO_PRICE: "PROMOTION_ZERO_PRICE",
  UNEXPLAINED_DIFFS: "UNEXPLAINED_DIFFS",
  INTAKE_ANSWERS_INVALID: "INTAKE_ANSWERS_INVALID",
  INTAKE_ORDER_NOT_READY: "INTAKE_ORDER_NOT_READY",
  INTAKE_SECTION_LOCKED: "INTAKE_SECTION_LOCKED",
  INTAKE_SECTION_NOT_REVIEWABLE: "INTAKE_SECTION_NOT_REVIEWABLE",
  ONBOARDING_BOOKING_HAS_CASE: "ONBOARDING_BOOKING_HAS_CASE",
  ONBOARDING_CASE_CLOSED: "ONBOARDING_CASE_CLOSED",
  ONBOARDING_CASE_NOT_OPEN: "ONBOARDING_CASE_NOT_OPEN",
  ONBOARDING_GATE_BLOCKED: "ONBOARDING_GATE_BLOCKED",
  ONBOARDING_SIGN_OFF_NOT_AVAILABLE: "ONBOARDING_SIGN_OFF_NOT_AVAILABLE",
  ONBOARDING_STEP_BEHIND_GATE: "ONBOARDING_STEP_BEHIND_GATE",
  ONBOARDING_STEP_NOT_PENDING: "ONBOARDING_STEP_NOT_PENDING",
  ONBOARDING_STEP_NOT_REACHED: "ONBOARDING_STEP_NOT_REACHED",
  ONBOARDING_STEP_WAIVED: "ONBOARDING_STEP_WAIVED",
  MONEY_INVARIANT: "MONEY_INVARIANT",
  PARKED_REVERSALS_UNRESOLVED: "PARKED_REVERSALS_UNRESOLVED",
  PARKED_REVERSAL_UNRESOLVABLE: "PARKED_REVERSAL_UNRESOLVABLE",
  REGULATED_POD_REQUIRED: "REGULATED_POD_REQUIRED",
  INSIGHT_WINDOW_INVALID: "INSIGHT_WINDOW_INVALID",
  STATEMENT_APPLY_DISCARDED: "STATEMENT_APPLY_DISCARDED",
  STATEMENT_APPLY_NOT_MATCHED: "STATEMENT_APPLY_NOT_MATCHED",
  STATEMENT_APPLY_NOTHING: "STATEMENT_APPLY_NOTHING",
  STATEMENT_APPLY_DUPLICATE_BILL: "STATEMENT_APPLY_DUPLICATE_BILL",
  STATEMENT_APPLY_WRONG_SUPPLIER: "STATEMENT_APPLY_WRONG_SUPPLIER",
  STATEMENT_APPLY_BILL_VOID: "STATEMENT_APPLY_BILL_VOID",
  STATEMENT_APPLY_BILL_DRAFT: "STATEMENT_APPLY_BILL_DRAFT",
  STATEMENT_APPLY_NO_BACKING_LINE: "STATEMENT_APPLY_NO_BACKING_LINE",
  STATEMENT_APPLY_OVER_LINE: "STATEMENT_APPLY_OVER_LINE",
  STATEMENT_APPLY_OVER_BALANCE: "STATEMENT_APPLY_OVER_BALANCE",
  /** 400 from the customer statement routes (W-1475): `asOf` or `to` is after the business's today in its own zone. Body carries `today`. Nothing was read. */
  STATEMENT_DATE_AFTER_TODAY: "STATEMENT_DATE_AFTER_TODAY",
  /** 400 from the customer statement routes (W-1475): `from` is after `to`. Nothing was read. */
  STATEMENT_RANGE_INVERTED: "STATEMENT_RANGE_INVERTED",
  /** 400 from the customer statement routes (W-1475): the period is longer than `maxMonths` (13) months. Body carries `maxMonths`. Nothing was read. */
  STATEMENT_RANGE_TOO_LONG: "STATEMENT_RANGE_TOO_LONG",
  /** 400 from the customer statement routes (W-1475): a period (`from`/`to`) on an OPEN statement, or `asOf` on an ACTIVITY one. Nothing was read. */
  STATEMENT_OPTION_MISMATCH: "STATEMENT_OPTION_MISMATCH",
  /** 500 from the customer statement routes (W-1475): an activity ledger whose restated opening plus its lines is not the closing balance read for the period end. A code bug, never a customer state; nothing is printed. */
  STATEMENT_LEDGER_MISMATCH: "STATEMENT_LEDGER_MISMATCH",
  /** 500 from the customer statement routes (W-1989): the activity ledger's rebuilt opening is not the reader's own balance at the period start. A code bug, never a customer state; nothing is printed. */
  STATEMENT_LEDGER_OPENING_MISMATCH: "STATEMENT_LEDGER_OPENING_MISMATCH",
  /** 500 from the customer statement routes (W-1475): the events before an activity period net below zero, which the statement basis never does. A code bug; nothing is printed. */
  STATEMENT_LEDGER_NEGATIVE_OPENING: "STATEMENT_LEDGER_NEGATIVE_OPENING",
  /** 500 from the customer statement routes (W-1475): an activity ledger event with a bad amount or day (or an inverted period) reached the ledger. A code bug; nothing is printed. */
  STATEMENT_LEDGER_BAD_INPUT: "STATEMENT_LEDGER_BAD_INPUT",
  /** 500 from the receivables reader (W-1475 S1): a historical `at` that is not a local midnight in the tenant's zone (the end of a statement day). A code bug; nothing was read. */
  RECEIVABLES_AT_NOT_DAY_END: "RECEIVABLES_AT_NOT_DAY_END",
  /** 500 from the receivables reader (W-1475 S1): a historical `at` at or after `now` (today's figures come from the default body). A code bug; nothing was read. */
  RECEIVABLES_AT_NOT_PAST: "RECEIVABLES_AT_NOT_PAST",
  /** 500 from the receivables reader (W-1475 S1): a historical `at` with order `issuedNewestFirst`; the historical body reads in due order only. A code bug; nothing was read. */
  RECEIVABLES_AT_ORDER_UNSUPPORTED: "RECEIVABLES_AT_ORDER_UNSUPPORTED",
  SUPPLIER_PAYMENT_NOT_POSITIVE: "SUPPLIER_PAYMENT_NOT_POSITIVE",
  SUPPLIER_PAYMENT_FULLY_PAID: "SUPPLIER_PAYMENT_FULLY_PAID",
  SUPPLIER_PAYMENT_OVER_BALANCE: "SUPPLIER_PAYMENT_OVER_BALANCE",
  SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT: "SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT",
  SUPPLIER_ALLOCATION_WRONG_SUPPLIER: "SUPPLIER_ALLOCATION_WRONG_SUPPLIER",
  SUPPLIER_ALLOCATION_BILL_VOID: "SUPPLIER_ALLOCATION_BILL_VOID",
  SUPPLIER_ALLOCATION_OVER_BALANCE: "SUPPLIER_ALLOCATION_OVER_BALANCE",
  COUNTER_SALES_DISABLED: "COUNTER_SALES_DISABLED",
  /** 403 from a promotion create, edit, pause/resume or delete while the business has promotions turned off (SA-1032). Existing promotions stay readable. */
  PROMOTIONS_OFF: "PROMOTIONS_OFF",
  /** 422 from the products list / ids / CSV when the Low or In-stock filter would match more than LOW_STOCK_ID_CAP products: narrow the filter (SA-1002). */
  LOW_STOCK_TOO_MANY: "LOW_STOCK_TOO_MANY",
  /** 409 from a counter-sale tender, a payment edit or a refund dated inside a window that has been closed (the closed day's totals never move). Record it with today's date instead. */
  COUNTER_SALE_DAY_CLOSED: "COUNTER_SALE_DAY_CLOSED",
  /** 409 from POST /invoices/:id/payments: a CASH payment on a counter sale dated before the latest standing day close would change that closed Z report (body carries `closedThrough`, ISO). Record it with today's date. */
  DAY_CLOSED_FOR_PAYMENT_DATE: "DAY_CLOSED_FOR_PAYMENT_DATE",
  /** 409 from POST /orders/counter-sale/day-close: this window was closed by another request first (a first-close race). */
  DAY_ALREADY_CLOSED: "DAY_ALREADY_CLOSED",
  /** 409 from POST /orders/counter-sale/drawer/opening-float: this window's opening float was already counted with a different amount (an identical amount replays the existing row). Only an admin can correct it (PATCH). */
  COUNTER_FLOAT_ALREADY_COUNTED: "COUNTER_FLOAT_ALREADY_COUNTED",
  /** 404 from PATCH /orders/counter-sale/drawer/opening-float: no opening float was counted for that register and window. */
  COUNTER_FLOAT_NOT_COUNTED: "COUNTER_FLOAT_NOT_COUNTED",
  /** 409 from PATCH /orders/counter-sale/drawer/opening-float: the float is no longer the amount the admin's screen showed (expectedAmount), so another correction landed first. Reload and retry. */
  COUNTER_FLOAT_CHANGED: "COUNTER_FLOAT_CHANGED",
  /** 409 from POST or PATCH /orders/counter-sale/drawer/opening-float: windowStart is not the register's open window (a close already covers it, or it is not the window DayCloseState.preview.windowStart names). Reload the day-close state. */
  COUNTER_FLOAT_WINDOW_NOT_OPEN: "COUNTER_FLOAT_WINDOW_NOT_OPEN",
  /** 409 from POST /orders/counter-sale/parked: this register already holds the maximum open parked carts (COUNTER_PARK_MAX_PER_REGISTER); resume or discard one first. */
  PARK_LIMIT: "PARK_LIMIT",
  /** 404 from resume / discard of a parked cart: it was already taken back (by another till), discarded, or has expired. */
  PARK_TAKEN: "PARK_TAKEN",
  /** 409 from POST /orders/counter-sale/parked: the client-minted park id already names a row this park may not replay (another tenant's or register's, or one already taken back or expired). Park again; the client mints a new id. */
  PARK_ID_CONFLICT: "PARK_ID_CONFLICT",
  WALK_IN_NO_ACCOUNT: "WALK_IN_NO_ACCOUNT",
  WALK_IN_WITH_CUSTOMER: "WALK_IN_WITH_CUSTOMER",
  WALK_IN_OPEN_CREDIT: "WALK_IN_OPEN_CREDIT",
  /** 409 from a credit-note writer, the inline return capture and the return refund: a walk-in return is refunded at the till, never kept as store credit on the shared walk-in account (body carries `cause`: STORE_CREDIT, ROLE, NOT_PAID_IN_FULL, PAID_WITH_STORE_CREDIT or ZERO_TOTAL). Nothing is written. */
  WALK_IN_STORE_CREDIT_REFUSED: "WALK_IN_STORE_CREDIT_REFUSED",
  COUNTER_TENDER_SHORT: "COUNTER_TENDER_SHORT",
  COUNTER_CHECK_NUMBER_REQUIRED: "COUNTER_CHECK_NUMBER_REQUIRED",
  COUNTER_CHECK_POSTDATED: "COUNTER_CHECK_POSTDATED",
  COUNTER_EXPECTED_METHOD_NEEDS_ON_ACCOUNT: "COUNTER_EXPECTED_METHOD_NEEDS_ON_ACCOUNT",
  COUNTER_PAYMENT_EXCEEDS_TOTAL: "COUNTER_PAYMENT_EXCEEDS_TOTAL",
  COUNTER_PAYMENT_NOT_RECORDED: "COUNTER_PAYMENT_NOT_RECORDED",
  /**
   * 409 on a createSale replay whose order was changed (e.g. cancelled) after the first attempt. The sale
   * EXISTS — the client must treat it as an UNKNOWN outcome: never as "nothing was charged", never drop the
   * Idempotency-Key and re-ring (that would double-sell). Open the order from the orders list instead.
   */
  COUNTER_SALE_ORDER_CHANGED: "COUNTER_SALE_ORDER_CHANGED",
  /**
   * 409 from the counter-sale POST: this Idempotency-Key already belongs to an ordinary (non-counter) order. The
   * counter POST refuses it before any write; use a fresh key.
   */
  COUNTER_SALE_KEY_CONFLICT: "COUNTER_SALE_KEY_CONFLICT",
  /**
   * 400 (W-1188): a typed order date is outside what the policy accepts (the office: no day after the tenant's today; the
   * counter: up to 366 days ahead; both: not before two years back). Carries {policy, min, max}; clients show their own copy.
   */
  ORDER_DATE_OUT_OF_RANGE: "ORDER_DATE_OUT_OF_RANGE",
  /**
   * 409 (W-1188): the order date falls in a filed and locked regulated period for a category in the cart. Refused before
   * anything is written. Carries {periodKey, categoryName}.
   */
  ORDER_DATE_PERIOD_LOCKED: "ORDER_DATE_PERIOD_LOCKED",
  /**
   * 403 from the counter-sale POST (POS-5): a line carries a real price change (a price off the server's own price
   * for this customer) from a caller who may not edit prices (`canEditPrices`: account admins only today). Raised
   * before anything is written; the Idempotency-Key is not consumed. A typed price equal to the server's is no change.
   */
  PRICE_EDIT_NOT_PERMITTED: "PRICE_EDIT_NOT_PERMITTED",
  /** 400 on deactivating, deleting or merging the tenant's system walk-in customer (counter sales own it). */
  WALK_IN_PROTECTED: "WALK_IN_PROTECTED",
  /**
   * 403 from `PATCH /orders/:id/fulfill-path` switching an order to PICKUP (POS mode, SA-763r): the caller lacks the
   * `USE_POS_MODE` staff capability (drivers, buyers, no principal). Raised before anything is read or written.
   */
  POS_MODE_NOT_PERMITTED: "POS_MODE_NOT_PERMITTED",
  /**
   * 409 from `PATCH /orders/:id/fulfill-path` to PICKUP: the order's route-run link changed between the read and
   * the write (a dispatch attached it), so releasing the old link would have cleared a fresh one. Nothing was written.
   */
  ORDER_RUN_LINK_CHANGED: "ORDER_RUN_LINK_CHANGED",
  ORDER_HAS_RETURN: "ORDER_HAS_RETURN",
  /**
   * W-769 (SA-862 rule 4): PATCH /invoices/:id/payments/:paymentId, 409: confirming (DRAFT → PAID) or reopening (VOID → PAID) a
   * payment when real money already covers the invoice. Nothing written; void it or move it to the customer's credit.
   */
  UNCONFIRMED_PAYMENT_SUPERSEDED: "UNCONFIRMED_PAYMENT_SUPERSEDED",
  /**
   * W-1473 C6: PATCH /invoices/:id/payments/:paymentId, 409: the payment is a bounced check (VOID, checkStatus BOUNCED),
   * which can never be reopened or confirmed again. Nothing written; record the replacement as a new payment.
   */
  PAYMENT_BOUNCED_FINAL: "PAYMENT_BOUNCED_FINAL",
  /**
   * B1618: PATCH /invoices/:id/payments/:paymentId, 409: the stored payment is VOID (bounced included) and the edit changes
   * its amount, method, reference, paidAt, settledAt or bankCharges. Nothing written; notes stay editable and a reopen
   * passes only with the stored figures.
   */
  PAYMENT_VOID_LOCKED: "PAYMENT_VOID_LOCKED",
  /**
   * W-1503 H-3 (M2): PATCH /invoices/:id/payments/:paymentId, 409: the payment is VOID and its route stop's at-door
   * over-collection advance was reversed when it was voided (RUN:<run>:STOP:<stop>:REVERSED). Any move out of VOID is
   * refused. Nothing written; record the payment again.
   */
  PAYMENT_REOPEN_ADVANCE_REVERSED: "PAYMENT_REOPEN_ADVANCE_REVERSED",
  /**
   * W-1899: DELETE or PATCH /invoices/:id/payments/:paymentId/void (and a PATCH status VOID), 409: the payment is
   * confirmed and its receipt kept credit, and no reason was sent. The body carries the impact (what would reopen).
   * Nothing written; send reason STAFF_VOID or MISAPPLIED.
   */
  VOID_REASON_REQUIRED: "VOID_REASON_REQUIRED",
  /**
   * W-1899: a STAFF_VOID of a receipt that kept credit, 409: an advance's balance is not its amount less its live uses
   * (for instance the credit was paid back in cash). Both figures are in the body. Nothing written.
   */
  KEPT_CREDIT_UNRECONCILED: "KEPT_CREDIT_UNRECONCILED",
  /**
   * W-1899: a STAFF_VOID of a receipt that kept credit, 409: the credit paid more invoices than one step can undo.
   * The use count is in the body; remove the credit from some invoices first. Nothing written.
   */
  KEPT_CREDIT_TOO_WIDE: "KEPT_CREDIT_TOO_WIDE",
  /**
   * W-1899: PATCH /invoices/:id/payments/:paymentId, 409: the amount of a payment whose receipt kept credit, or its
   * un-confirm, would leave that credit standing for money that never arrived as recorded. Void and record the receipt
   * again. Every other field still saves. Nothing written.
   */
  KEPT_CREDIT_AMOUNT_LOCKED: "KEPT_CREDIT_AMOUNT_LOCKED",
  /**
   * SA-1552 PR1 (customer credit refund writer): 400 when the request itself is wrong (`reason` names the field: AMOUNT,
   * AMOUNT_ABOVE_CREDIT, REASON, REFERENCE, TENDER, KEY). Nothing written.
   */
  REFUND_REQUEST_INVALID: "REFUND_REQUEST_INVALID",
  /**
   * SA-1552 PR1: 409, this credit cannot be paid out (void, expired, frozen, not confirmed, or the refund was already
   * decided). The refusals that already have a code (walk-in, unpaid invoice) keep it. Nothing written.
   */
  REFUND_NOT_AVAILABLE: "REFUND_NOT_AVAILABLE",
  /**
   * SA-1552 PR1: 409, the credit holds less than the payout asks (it was spent, or paid out, after the request). On an
   * approval the row stays REQUESTED. Nothing written.
   */
  REFUND_CREDIT_CHANGED: "REFUND_CREDIT_CHANGED",
  REFUND_REGISTER_UNKNOWN: "REFUND_REGISTER_UNKNOWN",
  REFUND_NOT_PERMITTED: "REFUND_NOT_PERMITTED",
  /**
   * W-1899: PATCH /invoices/:id/payments/:paymentId, 409: status VOID was sent together with a changed amount, method
   * or any other edit field. Void and edit are separate. Nothing written.
   */
  PAYMENT_VOID_EDIT_MIXED: "PAYMENT_VOID_EDIT_MIXED",
  /**
   * W-1503 H-3 (R-1311): DELETE /invoices/:id/payments/:paymentId (and a run stop reopen), 400: the stop's at-door
   * over-collection advance has already been applied to invoices, so it can't be reversed. Nothing written; release its
   * applications first.
   */
  RUN_ADVANCE_ALREADY_APPLIED: "RUN_ADVANCE_ALREADY_APPLIED",
  /**
   * 400 from `PATCH /orders/:id/fulfill-path` from PICKUP to ROUTE or SHIP: the customer has no address on file,
   * so there is nowhere to deliver to and no state to judge selling restrictions on. Nothing was written.
   */
  ORDER_DELIVERY_ADDRESS_MISSING: "ORDER_DELIVERY_ADDRESS_MISSING",
  /**
   * 404 from GET /orders/counter-sale/by-key/:key: NO sale exists for this Idempotency-Key in this tenant.
   * A definitive answer (unlike a timeout): the clerk may ring the sale again with a new key.
   */
  COUNTER_SALE_NOT_FOUND: "COUNTER_SALE_NOT_FOUND",
  /**
   * 404 from GET /invoices/payments/by-key/:key (SA-824): NO payment, advance or invoice payment is recorded
   * under this Idempotency-Key in this tenant YET. NOT definitive: a payment may still be in flight, so the
   * dialog never releases on it (SA-824 race ruling 5); only POST …/resolve (found | tombstoned) releases.
   */
  PAYMENT_KEY_NOT_FOUND: "PAYMENT_KEY_NOT_FOUND",
  /**
   * 409 from the customer money-in writers (POST /invoices/payments/record, POST /invoices/:id/payments,
   * POST /customers/:id/advance-payments) on an Idempotency-Key that "Check payment status" already resolved
   * to a TOMBSTONE (SA-824 race ruling 2): nothing was recorded under the key and NOTHING was written by this
   * request. Definitive: the dialog releases the key and starts a new payment.
   */
  PAYMENT_KEY_RESOLVED: "PAYMENT_KEY_RESOLVED",
  /**
   * 409 from POST /invoices/payments/by-key/:key/resolve (SA-824 race ruling 3) when the resolve waited the
   * full lock timeout behind an UNCOMMITTED payment under the same key (or meets a key that is claimed and not
   * yet completed). NOT an answer: the payment may still commit. Retryable; the dialog keeps the key locked.
   */
  PAYMENT_KEY_IN_FLIGHT: "PAYMENT_KEY_IN_FLIGHT",
  /**
   * The `reason` of the 409 IDEMPOTENCY_KEY_CONFLICT the customer money-in writers send when an Idempotency-Key
   * already recorded a DIFFERENT payment request (SA-824). It proves a payment may already exist under the key.
   * Thrown by the server and matched by the clients (`isPaymentKeyConflict`) through this ONE constant.
   */
  PAYMENT_MISMATCH: "PAYMENT_MISMATCH",
  /**
   * The `reason` of the 409 IDEMPOTENCY_KEY_CONFLICT that POST /inventory/movements/adjustment sends when its
   * Idempotency-Key already recorded a DIFFERENT stock adjustment (B1415 M1b, SA-1504 R4): the key's first call landed.
   * Thrown by the server and matched by the clients (`isAdjustmentKeyReused`) through this ONE constant.
   */
  ADJUSTMENT_MISMATCH: "ADJUSTMENT_MISMATCH",
  /**
   * 409 from every InvoicePayment writer that carries a typed reference (row 498, SA-837): a non-VOID payment of the
   * same customer, method, NORMALISED reference (trim, uppercase, no spaces or dashes) and amount already exists, with
   * no time window. The body names it (`existingPayment`: date, amount, invoice number). A staff caller may resend with
   * `recordAnyway: true` (one audit row). Never raised for the shared walk-in customer or between the payments of one
   * attempt. Nothing was written.
   */
  DUPLICATE_PAYMENT_REF: "DUPLICATE_PAYMENT_REF",
  /**
   * 409 from GET /orders/counter-sale/by-key/:key: the sale's PENDING or DELIVERED order exists but has NO invoice
   * rows at all (a half-written sale: the first attempt stopped before the invoice step). Re-POST with the same
   * Idempotency-Key to finish it. A voided or cancelled sale is COUNTER_SALE_VOIDED, never this.
   */
  COUNTER_SALE_INCOMPLETE: "COUNTER_SALE_INCOMPLETE",
  /**
   * 409: a counter sale was VOIDED after it was rung (its order cancelled, or every invoice VOID / WRITTEN_OFF). A
   * DEFINITIVE answer from GET .../by-key/:key and from a re-POST of the same key: start a new sale, never retry.
   * A re-POST never resurrects or re-charges it.
   */
  COUNTER_SALE_VOIDED: "COUNTER_SALE_VOIDED",
  /**
   * 503 from POST /orders/counter-sale/:orderId/void: the void could not take the order's counter-tender lock in time (a
   * tender or another void on the same sale is running). Nothing was written; retry the same call.
   */
  COUNTER_SALE_VOID_BUSY: "COUNTER_SALE_VOID_BUSY",
  /** 409 from the counter-sale void: a return exists for the order. Reverse the return in the office, do not void the sale. */
  COUNTER_SALE_VOID_HAS_RETURN: "COUNTER_SALE_VOID_HAS_RETURN",
  /**
   * 409 from the counter-sale void: the sale holds money the counter did not take (an applied credit note or advance, an
   * office payment, a deposited or cleared check). The office reverses it first; nothing was written.
   */
  COUNTER_SALE_VOID_FOREIGN_PAYMENT: "COUNTER_SALE_VOID_FOREIGN_PAYMENT",
  /** 409 from the counter-sale void: the sale was rung on an earlier day in the tenant's time zone (the window is today only). */
  COUNTER_SALE_VOID_NOT_TODAY: "COUNTER_SALE_VOID_NOT_TODAY",
  /**
   * 409 from GET /orders/counter-sale/by-key/:key: the sale EXISTS but staff changed its order (it moved past
   * PENDING/DELIVERED) and no invoice can be read back. Definitive: do not re-ring it, check with the office.
   * (A moved order that still has a live invoice reads back as the normal sale.)
   */
  COUNTER_SALE_CHANGED: "COUNTER_SALE_CHANGED",
  /** 400 from GET /orders/counter-sale/by-key/:key: the `?method=` is not CASH, CARD, CHECK or ON_ACCOUNT. */
  COUNTER_SALE_METHOD_INVALID: "COUNTER_SALE_METHOD_INVALID",
  /** 400 from GET /orders/counter-sale/today: `day` is not a real calendar day, or is after the tenant's today. */
  COUNTER_SALES_DAY_INVALID: "COUNTER_SALES_DAY_INVALID",
  /** 429 from POST /orders/:id/receipt: this order's receipt was already emailed its per-order maximum (default 3). Final: no retry. */
  RECEIPT_EMAIL_ORDER_LIMIT: "RECEIPT_EMAIL_ORDER_LIMIT",
  /** 429 from POST /orders/:id/receipt: the tenant's receipt emails for today reached the per-day maximum (default 100). Final for the day. */
  RECEIPT_EMAIL_DAY_LIMIT: "RECEIPT_EMAIL_DAY_LIMIT",
  /** 429 from POST /orders/:id/receipt: this address already received its per-day maximum of receipt emails from the tenant (default 5, counted across all statuses). Final for that address today; another address still works. */
  RECEIPT_EMAIL_ADDRESS_LIMIT: "RECEIPT_EMAIL_ADDRESS_LIMIT",
  /** 502 from POST /orders/:id/receipt: the email did not go out (no transport, a rejected address, a provider error). Nothing counted; the cashier may try again. */
  RECEIPT_EMAIL_NOT_SENT: "RECEIPT_EMAIL_NOT_SENT",
  /** 409 from POST /orders/:id/receipt: the order is cancelled or has no live invoice (every one VOID / WRITTEN_OFF, or none), so there is no receipt to send. */
  RECEIPT_NOT_AVAILABLE: "RECEIPT_NOT_AVAILABLE",
  /**
   * 409 from create(): this Idempotency-Key already belongs to ANOTHER customer's order. The order EXISTS: for
   * a counter sale that is an UNKNOWN outcome (never ring it again on a new key; ask GET .../by-key/:key).
   */
  IDEMPOTENCY_KEY_OTHER_ORDER: "IDEMPOTENCY_KEY_OTHER_ORDER",
  /**
   * 409 from create(): this Idempotency-Key already created an order with a DIFFERENT cart. The order EXISTS:
   * for a counter sale that is an UNKNOWN outcome (never ring it again on a new key; ask GET .../by-key/:key).
   */
  IDEMPOTENCY_KEY_CART_MISMATCH: "IDEMPOTENCY_KEY_CART_MISMATCH",
  /**
   * 409 from create(): this Idempotency-Key already created the order as a DRAFT and the new request is a real
   * order (or the reverse). The body carries `orderId`: open that order to confirm it, never resubmit on a new key.
   */
  IDEMPOTENCY_KEY_DRAFT_MISMATCH: "IDEMPOTENCY_KEY_DRAFT_MISMATCH",
  /**
   * 400 from create(): a CUSTOMER (buyer) asked for a DRAFT order. A draft is the staff working copy and is
   * judged only when promoted, so a buyer-started one is refused outright. Nothing is written.
   */
  ORDER_DRAFT_STAFF_ONLY: "ORDER_DRAFT_STAFF_ONLY",
  /** 403 from POST /orders: `offline: true` from a CUSTOMER or DRIVER (SA-1124). Staff only; checked before any merge logic. */
  OFFLINE_STAFF_ONLY: "OFFLINE_STAFF_ONLY",
  /** 400 from POST /orders: `offline: true` with `appliedCreditNotes` (SA-1124). Credits are applied online only. */
  OFFLINE_CREDITS_ONLINE_ONLY: "OFFLINE_CREDITS_ONLINE_ONLY",
  /** 400 from POST /orders: `offline: true` with a field that books money (an inline return credit; SA-1124). */
  OFFLINE_PAYMENT_ONLINE_ONLY: "OFFLINE_PAYMENT_ONLINE_ONLY",
  /** 400 from POST /orders: `offline: true` with `immediateDelivery` (SA-1124). Delivered-now is an online step. */
  OFFLINE_IMMEDIATE_DELIVERY_ONLINE_ONLY: "OFFLINE_IMMEDIATE_DELIVERY_ONLINE_ONLY",
  /** 400 from POST /orders (`status: "DRAFT"` with `immediateDelivery`, SA-1158) and POST /orders/sell (`asDraft` with deliveredNow, IF-1S.7 7b). Finish the draft first, then deliver it. */
  ORDER_DRAFT_CANNOT_DELIVER_NOW: "ORDER_DRAFT_CANNOT_DELIVER_NOW",
  /** 400 from POST /orders: `offline: true` without a usable `offlineQuote` (SA-1124). Fails closed, nothing is written. */
  OFFLINE_QUOTE_REQUIRED: "OFFLINE_QUOTE_REQUIRED",
  /**
   * 409 from POST /orders/:id/review-flags/:flagId/resolve: a RESTRICTED, LICENSE_REQUIRED or CREDIT_BLOCKED flag
   * clears only by passing the draft's promotion, never by hand (SA-1124).
   */
  ORDER_REVIEW_FLAG_NOT_MANUAL: "ORDER_REVIEW_FLAG_NOT_MANUAL",
  /**
   * 409 from invoice send and every staff payment: the invoice's order carries an open PRICE_CHANGED_OFFLINE flag, so
   * the price drift must be reviewed first. Body `{ orderId, openKinds }`. Resolve the flag, then retry (SA-1124).
   */
  ORDER_REVIEW_REQUIRED: "ORDER_REVIEW_REQUIRED",
  /**
   * 400 from every order and invoice edit: the same stored line id appears twice in the incoming `items`. Checked on
   * the payload alone before any read or write, so nothing is saved; the client refreshes and resubmits once.
   */
  DUPLICATE_LINE_ID: "DUPLICATE_LINE_ID",
  /**
   * 400 from the BUYER order paths (create, the fold into an active order, edit lines): a boxed line (unitsPerBox > 1)
   * named BOTH a `qty` and a `boxes`/`pieces` split that disagree. Checked on the payload alone before any read or
   * write, so nothing is saved; the client re-derives the cart from qty and the buyer reviews it (row 531).
   */
  QTY_SPLIT_MISMATCH: "QTY_SPLIT_MISMATCH",
  /**
   * 409 at the stop (approve a customer ADD_ITEM): the request carries a quantity and a box split that disagree, so merging
   * it would bill the split's quantity. Nothing is written and the request stays open: the approver declines it (SA-1173 K2).
   */
  CHANGE_REQUEST_SPLIT_MISMATCH: "CHANGE_REQUEST_SPLIT_MISMATCH",
  /**
   * 503 from create(): the order WAS saved but its credit-note sync exhausted its retries. The body carries
   * `orderId`: open that order and apply the credits there; a replay of the key never applies them.
   */
  ORDER_SAVED_CREDITS_PENDING: "ORDER_SAVED_CREDITS_PENDING",
  IDEMPOTENCY_KEY_REQUIRED: "IDEMPOTENCY_KEY_REQUIRED",
  /** 400 from POST /orders/:id/pickup-complete: the order is not a PICKUP order. Nothing was written. */
  PICKUP_ONLY: "PICKUP_ONLY",
  /**
   * 409 from POST /orders/:id/pickup-complete: the pickup order is not ready to hand over (still DRAFT or
   * PENDING, PARTIALLY_DELIVERED, or CANCELLED). Nothing was written.
   */
  PICKUP_NOT_READY: "PICKUP_NOT_READY",
  /**
   * 409 from POST /orders/:id/ready-for-pickup (W-1043): the order is not a PICKUP, non-counter order at PENDING or
   * CONFIRMED (a ROUTE / SHIP order, a counter sale, or one already past Ready). Nothing was written.
   */
  ORDER_NOT_READYABLE: "ORDER_NOT_READYABLE",
  /** I-120 (SA-861 rule 2): POST /orders/:id/pickup-complete, 409: this business does not hand orders over at the store (no PICKUP method and the counter off). */
  COUNTER_COMPLETE_UNAVAILABLE: "COUNTER_COMPLETE_UNAVAILABLE",
  /**
   * 400 from a path switch to SHIP / PICKUP (PATCH /orders/:id/fulfill-path, and Complete at counter's switch): the order is on
   * an ACTIVE delivery run (SCHEDULED / IN_PROGRESS); remove it from the run first. Nothing was written.
   */
  ORDER_ON_ACTIVE_RUN: "ORDER_ON_ACTIVE_RUN",
  /** I-120 R9 (owner 7a Q2 = A): POST /orders/:id/pickup-complete, 409: the order has shipped with the carrier. Nothing written. */
  COUNTER_COMPLETE_SHIPPED: "COUNTER_COMPLETE_SHIPPED",
  /**
   * I-120 R8 (owner 7a Q1 = A): POST /orders/:id/pickup-complete, 409: the order is on a driver's run (SA-913); the body
   * carries `driverName` and `runId` for the confirm, which re-sends with `takeOffRun: true`. Nothing written.
   */
  COUNTER_COMPLETE_ON_RUN: "COUNTER_COMPLETE_ON_RUN",
  /** I-120 R8: POST /orders/:id/pickup-complete, 409: the driver has started that stop (with or without `takeOffRun`). Nothing written. */
  COUNTER_COMPLETE_STOP_STARTED: "COUNTER_COMPLETE_STOP_STARTED",
  /** W-776 (SA-925): pickup-complete's pre-check refused a closed day before the first write (nothing changed). */
  COUNTER_COMPLETE_DAY_CLOSED: "COUNTER_COMPLETE_DAY_CLOSED",
  /**
   * Row 590 (SA-978a): PATCH /orders/:id/status to DELIVERED, 409: the order rides a run stop that is not COMPLETED. The stop is the
   * one writer of a run order's delivery; complete it on the route, or take the order off the run first. Nothing written.
   */
  ORDER_DELIVERED_ON_ROUTE_STOP: "ORDER_DELIVERED_ON_ROUTE_STOP",
  /**
   * B1280: PATCH /orders/:id/status out of DELIVERED (Reopen order), 409: the order was delivered on a route run whose stop is
   * COMPLETED. The stop owns the stock and payment reversal, so reopen it from the run. Nothing written.
   */
  ORDER_ROUTE_STOP_COMPLETED: "ORDER_ROUTE_STOP_COMPLETED",
  /**
   * `paymentErrorCode` of a 200 from POST /orders/:id/pickup-complete: handed over with no payment sent, but
   * the final invoices leave money owing (a remainder or rebuild at DELIVERED). Retry with a payment.
   */
  PICKUP_PAYMENT_REQUIRED: "PICKUP_PAYMENT_REQUIRED",
  PICKUP_KEY_CONFLICT: "PICKUP_KEY_CONFLICT",
  PICKUP_INVOICE_MISSING: "PICKUP_INVOICE_MISSING",
  /**
   * SA-727 (counter refund). POST /returns/inline/:id/refund: the return was already resolved (store credit, or a refund
   * with a different tender or amount). 409. A same-tender, same-amount replay is a 200 with the stored result instead.
   */
  RETURN_ALREADY_RESOLVED: "RETURN_ALREADY_RESOLVED",
  /** W-863 (SA-945 MUST 6, G5): the return's credit actually issued in the sale's transaction is below what the credit gate netted (a concurrent return of the same sold line landed between the preview and the capture). 409; nothing is committed; carries `previewed` and `issued`. */
  RETURN_CREDIT_CHANGED: "RETURN_CREDIT_CHANGED",
  /** SA-727: the client's expectedAmount differs from the amount the server computed for the return. 409; carries `amount`. */
  REFUND_AMOUNT_CHANGED: "REFUND_AMOUNT_CHANGED",
  /** SA-727: a cash/card/check refund needs every source invoice paid in full (non-VOID, balance 0); otherwise issue store credit. 409. */
  REFUND_NEEDS_PAID_INVOICE: "REFUND_NEEDS_PAID_INVOICE",
  /** SA-749r2 item 9: a CASH refund above the cash applied to the sale minus the cash already refunded on it. 409; carries `maxCashRefund`. */
  REFUND_EXCEEDS_CASH_PAID: "REFUND_EXCEEDS_CASH_PAID",
  /**
   * SA-727 (F4): any part of a source invoice was paid with store credit (a CREDIT_NOTE or ADVANCE payment), so the return
   * goes back as store credit only: store credit is never turned into cash. 409 on the refund and on a REFUND capture.
   */
  REFUND_PAID_WITH_STORE_CREDIT: "REFUND_PAID_WITH_STORE_CREDIT",
  /** SA-727: a return that was refunded in cash/card/check cannot be cancelled (the money already left). 409. */
  RETURN_REFUNDED_CASH: "RETURN_REFUNDED_CASH",
  /** 409 from POST /returns/:id/undo: the return is refunded to credit but its credit memo is not linked yet (the mint is still running). Retryable; nothing was written (B1660). */
  RETURN_UNDO_CREDIT_PENDING: "RETURN_UNDO_CREDIT_PENDING",
  /** 409 from POST /returns/:id/undo: an old return with no refund method on file, so the undo cannot tell how the money went back. Nothing was written (B1660). */
  RETURN_UNDO_LEGACY: "RETURN_UNDO_LEGACY",
  /** 409 from POST /returns/:id/undo: the return closed at 0.00 (nothing was billed), so there is no credit to undo; fix the count in Inventory (owner 12-01). Nothing was written (B1660). */
  RETURN_UNDO_NOTHING_BILLED: "RETURN_UNDO_NOTHING_BILLED",
  /** 409 from POST /returns/:id/undo: the credit memo paid an invoice that was written off, so the credit cannot be pulled back. Nothing was written (B1660). */
  RETURN_UNDO_WRITTEN_OFF: "RETURN_UNDO_WRITTEN_OFF",
  /** 409 from POST /returns/:id/cancel: the return carries a live credit memo; undo it with POST /returns/:id/undo instead. Nothing was written (B1660). */
  RETURN_HAS_CREDIT_USE_UNDO: "RETURN_HAS_CREDIT_USE_UNDO",
  /** SA-727: the return is not in a state a refund can resolve (not captured, on hold, rejected, cancelled, or worth $0). 409. */
  RETURN_NOT_REFUNDABLE: "RETURN_NOT_REFUNDABLE",
  /** SA-727: the service-level refund gate (office roles only); also guards the REFUND capture and the store-credit conversion. 403. */
  REFUND_NOT_ALLOWED: "REFUND_NOT_ALLOWED",
  /**
   * Manual invoices due (platform-admin /rf-invoices). 409s: ALREADY_PAID / IS_VOID / NOT_PAID carry the
   * current `row`; NOTHING_TO_ISSUE, INVOICING_OFF (RF_INVOICING_MODE=off), NOT_MANUAL and NO_PRICE come from
   * POST tenants/:id/rf-invoices/issue. 400s: a missing or card-like payment reference, and a `paidAt` that
   * is more than 60 days back or in the future. Prefixed because a bare VOIDED / NO_PRICE is also data elsewhere.
   */
  RF_INVOICE_ALREADY_PAID: "RF_INVOICE_ALREADY_PAID",
  RF_INVOICE_IS_VOID: "RF_INVOICE_IS_VOID",
  RF_INVOICE_NOT_PAID: "RF_INVOICE_NOT_PAID",
  RF_INVOICE_NOTHING_TO_ISSUE: "RF_INVOICE_NOTHING_TO_ISSUE",
  RF_INVOICING_OFF: "RF_INVOICING_OFF",
  RF_INVOICE_NOT_MANUAL: "RF_INVOICE_NOT_MANUAL",
  RF_INVOICE_NO_PRICE: "RF_INVOICE_NO_PRICE",
  RF_INVOICE_REFERENCE_REQUIRED: "RF_INVOICE_REFERENCE_REQUIRED",
  RF_INVOICE_REFERENCE_LOOKS_LIKE_CARD: "RF_INVOICE_REFERENCE_LOOKS_LIKE_CARD",
  /** Create Tenant (platform-admin): the admin email or username is already used by a user in that tenant (400). */
  ACCOUNT_IDENTIFIER_IN_USE: "ACCOUNT_IDENTIFIER_IN_USE",
  /** Create Tenant (platform-admin): startMode "trial" was sent without trialLengthDays (400). Nothing was written. */
  TENANT_TRIAL_DAYS_REQUIRED: "TENANT_TRIAL_DAYS_REQUIRED",
  /** W-2916: the new Workspace ID has the wrong shape, is reserved, or would change the business's test class (400). */
  WORKSPACE_ID_INVALID: "WORKSPACE_ID_INVALID",
  /** W-2916: another business holds the Workspace ID (409). Nothing was written. */
  WORKSPACE_ID_TAKEN: "WORKSPACE_ID_TAKEN",
  /** W-2916: the business has customers, orders, invoices or buyer links, so its Workspace ID stays (409). */
  WORKSPACE_ID_BUSINESS_IN_USE: "WORKSPACE_ID_BUSINESS_IN_USE",
  // SA-1535: the tenant list has more businesses than the bucket scan can classify; a bucket or attention filter is refused, never a partial page.
  TENANT_BUCKET_SCAN_CAP_EXCEEDED: "TENANT_BUCKET_SCAN_CAP_EXCEEDED",
  RF_INVOICE_PAID_AT_TOO_OLD: "RF_INVOICE_PAID_AT_TOO_OLD",
  RF_INVOICE_PAID_AT_IN_FUTURE: "RF_INVOICE_PAID_AT_IN_FUTURE",
  /** Back office: an ACTIVE tenant cannot be moved to TRIAL (extend-trial or the status PATCH). 409. */
  TENANT_TRIAL_EXTEND_NOT_ALLOWED: "TENANT_TRIAL_EXTEND_NOT_ALLOWED",
  /** Back office: a manual activation whose prepaid window already ended is refused. 409. */
  ACTIVATION_PERIOD_ALREADY_ENDED: "ACTIVATION_PERIOD_ALREADY_ENDED",
  /** Back office: a manual activation's window would run over an already PAID RouteFlow invoice. 409. */
  ACTIVATION_OVERLAPS_PAID_PERIOD: "ACTIVATION_OVERLAPS_PAID_PERIOD",
  /** Back office: the payment a manual activation should replace is no longer the last one. 409. */
  ACTIVATION_LAST_PAYMENT_CHANGED: "ACTIVATION_LAST_PAYMENT_CHANGED",
  /** 403 `code` when an operator holds none of the feature groups an endpoint needs; `groups` lists them. */
  PERMISSION_DENIED: "PERMISSION_DENIED",
  /** W-3531: 403 `code` when the operator's ready-made access does not include the endpoint. */
  ACCESS_NOT_INCLUDED: "ACCESS_NOT_INCLUDED",
  /** W-3531: 403 `code` when that access includes the endpoint, not a field or value sent with it. */
  ACCESS_FIELD_NOT_INCLUDED: "ACCESS_FIELD_NOT_INCLUDED",
  /** W-3531: 409 for that access when a sale has a restricted product; `message` names it. */
  ACCESS_PRODUCT_RESTRICTED: "ACCESS_PRODUCT_RESTRICTED",
  /** 409 from PUT /users/:id/permissions: `expectedVersion` is stale (reload and retry). */
  PERMISSIONS_VERSION_CONFLICT: "PERMISSIONS_VERSION_CONFLICT",
  /** 400 from PUT /users/:id/permissions: `granted` names a group `drawn` does not. */
  PERMISSIONS_GRANTED_NOT_DRAWN: "PERMISSIONS_GRANTED_NOT_DRAWN",
  /** 400 from GET and PUT /users/:id/permissions: the person is not an operator. */
  PERMISSIONS_TARGET_NOT_OPERATOR: "PERMISSIONS_TARGET_NOT_OPERATOR",
  /** A product's parent cannot be used (400); `reason` names the rule. See the header list. */
  PRODUCT_PARENT_INVALID: "PRODUCT_PARENT_INVALID",
  /** A tenant time zone write named something that is not an IANA zone (400, SA-738). Nothing was written. */
  INVALID_TIME_ZONE: "INVALID_TIME_ZONE",
  /** 400 from PATCH /settings/invoice: the footer text is over the line cap or the character limit. Nothing was written. */
  FOOTER_TEXT_TOO_LONG: "FOOTER_TEXT_TOO_LONG",
  /**
   * 422 from GET /invoices?isOverdue=true: more than 10 000 invoices owe a balance past their due day for the
   * tenant (or the customer asked for), so the list is refused rather than silently truncated (SA-770).
   * Narrow by customer and retry. Nothing was read.
   */
  OVERDUE_FILTER_TOO_BROAD: "OVERDUE_FILTER_TOO_BROAD",
  /**
   * 400 from POST /invoices/:id/send-reminder: the invoice has no balance due (exactly paid, overpaid or fully
   * credited but not marked PAID), so there is nothing to remind about. Nothing was sent (SA-770).
   */
  REMINDER_NO_BALANCE_DUE: "REMINDER_NO_BALANCE_DUE",
  /**
   * 400 from POST /invoices/:id/send-reminder: the invoice is an opening balance imported from the old system, and a
   * reminder is refused for it by default (IF-3c). Nothing was sent. The tenant key to allow it is LATER.
   */
  REMINDER_OPENING_INVOICE: "REMINDER_OPENING_INVOICE",
  /**
   * 400 from POST /invoices/:id/send-reminder: the invoice is not an issued, unpaid one (a DRAFT that was never
   * sent, or a PAID, VOID or WRITTEN_OFF invoice), so a payment reminder makes no sense. Nothing was sent (row 318).
   */
  REMINDER_NOT_ISSUED: "REMINDER_NOT_ISSUED",
  /**
   * 410 from GET /auth/google/:tenantSlug and GET /auth/google/:tenantSlug/callback: the legacy per-tenant
   * Google sign-in routes are retired. Fixed body, nothing from the request echoed; use the standard Google
   * sign-in (GET /auth/google).
   */
  SIGN_IN_ROUTE_RETIRED: "SIGN_IN_ROUTE_RETIRED",
  /**
   * 403 from a billing action (subscribe, checkout, portal, plan change, add-on enable/disable) taken in a support
   * session. Fixed body; nothing was written. Reads stay available (SA-778).
   */
  IMPERSONATION_NOT_ALLOWED: "IMPERSONATION_NOT_ALLOWED",
  /**
   * 409 from PATCH /users/:id/status: a tenant admin tried to set their OWN account INACTIVE or SUSPENDED. Refused so
   * a workspace can never lose the person changing it; another admin must do it. Nothing was written (Perms PR1 M2).
   */
  SELF_DEACTIVATION_REFUSED: "SELF_DEACTIVATION_REFUSED",
  /**
   * 409 from PATCH /users/:id/status: deactivating this account would leave the workspace with no ACTIVE tenant
   * admin (nobody could manage users, billing or settings again). Make someone else an admin first. Nothing was
   * written (Perms PR1 M2).
   */
  LAST_TENANT_ADMIN: "LAST_TENANT_ADMIN",
  /**
   * From POST platform-admin/tenants/:id/reset-admin-password. 404: no business admin exists (NO_TENANT_ADMIN), or the
   * `userId` sent is not a non-deleted TENANT_ADMIN of this business (TENANT_ADMIN_NOT_FOUND). 409: the admin has not
   * confirmed their email yet, so there is no password to reset (ADMIN_PENDING_SIGNUP), or the account is turned off
   * (ADMIN_NOT_ACTIVE), or `letIn` was asked for an admin who can sign in already: they confirmed themselves
   * (ADMIN_ALREADY_CONFIRMED), or were let in and have not used the temporary password yet (ADMIN_ALREADY_LET_IN).
   * Nothing was written.
   */
  NO_TENANT_ADMIN: "NO_TENANT_ADMIN",
  TENANT_ADMIN_NOT_FOUND: "TENANT_ADMIN_NOT_FOUND",
  ADMIN_PENDING_SIGNUP: "ADMIN_PENDING_SIGNUP",
  ADMIN_NOT_ACTIVE: "ADMIN_NOT_ACTIVE",
  ADMIN_ALREADY_CONFIRMED: "ADMIN_ALREADY_CONFIRMED",
  ADMIN_ALREADY_LET_IN: "ADMIN_ALREADY_LET_IN",
  /**
   * 409 from the tier-rules setting (any tier discount above 0%) and from every order-unit switch (product, tier,
   * customer, "Apply to existing products"): they stay off until every writer of the pack price columns uses the one
   * write path (SA-795 h). Fixed body; nothing was written.
   */
  PRICING_RULES_NOT_READY: "PRICING_RULES_NOT_READY",
  /**
   * 400 from POST/PATCH /products and PATCH /settings/margin: the request tried to SET the costing method FIFO or LIFO,
   * which are retired (a stored FIFO/LIFO is costed as average cost). Use AVCO, STANDARD or LAST_COST. Fixed body;
   * nothing was written (SA-804 (1), B1232).
   */
  COSTING_METHOD_RETIRED: "COSTING_METHOD_RETIRED",
  /**
   * 409 from POST /products/:productId/prices and POST /prices/undo (units v2): the product's priceRevision, its price state
   * (SA-796 R-1 value compare-and-set) or a customer cell's expected price changed since the grid was read. Body carries
   * `revision`. Nothing was written; reload the grid.
   */
  LADDER_REVISION_STALE: "LADDER_REVISION_STALE",
  /** 400 from POST /products/:productId/prices: the pricing core refused a value (zero/junk, the anchor's Retail cleared); body carries `problems`. */
  PRICE_EDIT_INVALID: "PRICE_EDIT_INVALID",
  /** 409 from POST /products/:productId/prices/undo: that audit row is not a price save of this product, or it was already undone. */
  PRICE_UNDO_UNAVAILABLE: "PRICE_UNDO_UNAVAILABLE",
  /**
   * 409 from PATCH /products/:id (SA-946, SA-961 R1): the save introduces a pack size (blank or 1 to N > 1) on a product
   * that holds stock or cost, and the request did not say what the stock number meant. Send `packReading`: "box" (240 is
   * 240 boxes; stock, reorder levels and cost become pieces) or "piece" (nothing converts). Nothing was written.
   */
  PACK_READING_REQUIRED: "PACK_READING_REQUIRED",
  /**
   * 409 from PATCH /products/:id (SA-946): the "box" answer would take stock or a reorder level past what its column
   * holds. Never clamped; nothing was written. The "piece" answer, or a smaller pack, still saves.
   */
  PACK_CONVERSION_TOO_LARGE: "PACK_CONVERSION_TOO_LARGE",
  /**
   * 409 from a vendor bill's revert to draft and a purchase order's re-apply (SA-1093): the document was received before a
   * Boxes answer, so its lines are in the old unit. `document` says which ("bill", "purchase-order"). A bill's void still works.
   * Nothing was written.
   */
  RECEIVED_BEFORE_PACK: "RECEIVED_BEFORE_PACK",
  /**
   * 409 from PATCH /products/:id (SA-1093): the "box" answer while an open order holds a line with its own unit or box split,
   * which a cancel would credit in the old unit. `orderId` and `orderNumber` name one order. The "piece" answer still saves.
   * Nothing was written.
   */
  PACK_OPEN_LINES: "PACK_OPEN_LINES",
  /**
   * 400 from POST /platform-admin/tenants/:id/business-capabilities (and its /preview) when no capability is ticked
   * (BO-04): at least one of Delivery, Shipping or Counter is needed. Fixed body; nothing was written.
   */
  BUSINESS_CAPABILITIES_EMPTY: "BUSINESS_CAPABILITIES_EMPTY",
  /** W1: the first question on a new account's dashboard. 400 nothing ticked; 400 an unknown key or a non-boolean; 409 not open for this account. */
  FIRST_RUN_EMPTY: "FIRST_RUN_EMPTY",
  FIRST_RUN_INVALID: "FIRST_RUN_INVALID",
  FIRST_RUN_CLOSED: "FIRST_RUN_CLOSED",
  /**
   * 503 from every server-priced order path (buyer checkout, standing orders, returns, order edits) when the customer has
   * typed unit prices but the units_prices_v2 flag could not be read (the override or plan lookup failed). Retryable: nothing
   * was written, so the caller never gets the tier price instead of the customer's typed price.
   */
  CUSTOMER_PRICES_UNAVAILABLE: "CUSTOMER_PRICES_UNAVAILABLE",
  /**
   * 409 from PATCH /drafts/:id (SA-817 A): the request's `expectedUpdatedAt` is not the draft's current `updatedAt`, so another device
   * changed it after this client's last sync. Nothing was written. The body carries `current` (the server's version); the client keeps
   * BOTH ("Keep this one or open the other?"), never overwrites.
   */
  DRAFT_CHANGED: "DRAFT_CHANGED",
  /** 404 from /drafts/:id (SA-1234): the draft itself is gone (or not the caller's). Any other 404 is a missing reference, not a gone draft. */
  DRAFT_NOT_FOUND: "DRAFT_NOT_FOUND",
  /**
   * 409 from void / revert-to-draft / delete (and a per-bill `skipped` entry of the bulk delete) of a vendor bill that still carries CASH
   * payments (B288, SA-814 R5-3). Body carries `amount` (the rounded cash total). Nothing was written; move the payments to a supplier
   * credit first (POST /vendor-bills/:id/payments/:paymentId/move-to-credit).
   */
  BILL_HAS_PAYMENTS: "BILL_HAS_PAYMENTS",
  /** 409 (W-1483 P4a-2): a bill that backs purchase-order charges (live or voided) cannot be deleted; it can be voided. */
  BILL_HAS_PO_CHARGES: "BILL_HAS_PO_CHARGES",
  /** 409 from move-to-credit: the payment is a draw of supplier credit (void or delete hands it back), not cash. */
  BILL_PAYMENT_NOT_CASH: "BILL_PAYMENT_NOT_CASH",
  /** 409 from move-to-credit: the bill has no supplier, so there is no account to hold the credit. */
  BILL_PAYMENT_NO_SUPPLIER: "BILL_PAYMENT_NO_SUPPLIER",
  /** 409 from PATCH and DELETE /vendor-bills/:id/payments/:paymentId (W-3629): one payment over several bills. */
  BILL_PAYMENT_IN_GROUP: "BILL_PAYMENT_IN_GROUP",
  /**
   * 400 from PUT /platform-admin/app-links: a link is not an https URL with a host (or is over 2048 characters);
   * body carries `field` (the link's name). Nothing was written.
   */
  APP_LINK_URL_INVALID: "APP_LINK_URL_INVALID",
  /** 400 from POST /customers/merge: the two customers are not both of the session's one business (W-763). Names no tenant. */
  CUSTOMER_MERGE_TENANT_MISMATCH: "CUSTOMER_MERGE_TENANT_MISMATCH",
  /** 409 from an inline return cancel: the credit note gained a payment on another invoice while the cancel locked its rows (SA-920). Retryable: the retry locks the full set. */
  RETURN_CANCEL_RETRY: "RETURN_CANCEL_RETRY",
  /** 400 from an inline return cancel (the web "Undo", B1660): part of the credit memo was used somewhere the cancel cannot find and restore. Nothing was written. */
  RETURN_CREDIT_CONSUMED: "RETURN_CREDIT_CONSUMED",
  /** 409 from DELETE /routes/:id and DELETE /route-runs/:id: the route or run holds delivery records (POD, signatures, payments); deactivate it instead (SA-842). Nothing was written. */
  ROUTE_HAS_DELIVERY_EVIDENCE: "ROUTE_HAS_DELIVERY_EVIDENCE",
  /** 400 from POST /routes/:id/optimize and /route-runs/:id/optimize: some stops have no map position; body carries `count` and `names`. Nothing was written (UXG B14). */
  ROUTE_STOPS_NOT_PLACED: "ROUTE_STOPS_NOT_PLACED",
  /** 400 from POST /auth/confirm-email-change: the link is unknown, used, expired, replaced by a newer request, burned by an account change, or the email moved since the request. One answer for all of them; nothing was written (B461, SA-1116). */
  EMAIL_CHANGE_LINK_INVALID: "EMAIL_CHANGE_LINK_INVALID",
  /** 409 from POST /auth/confirm-email-change: the new address now belongs to another account of the business. Nothing was written (B461, SA-1116). */
  EMAIL_TAKEN: "EMAIL_TAKEN",
  /** 409 from PATCH /users/:id: a login-email change that must wait for the new address was asked for an account that is not ACTIVE, or is deleted; the confirm could never land. Nothing was written and no mail was sent (B461, SA-1126). */
  EMAIL_CHANGE_ACCOUNT_INACTIVE: "EMAIL_CHANGE_ACCOUNT_INACTIVE",
  /** 400 from POST /auth/verify-email: the sign-up link is validly signed but past its 24h expiry. Get a new one from POST /public/tenants/resend-verification (B2). */
  VERIFICATION_LINK_EXPIRED: "VERIFICATION_LINK_EXPIRED",
  /** 400 from POST /users/operator: a driver account is created from the Drivers page (it needs a driver profile), never from Add User. Nothing was written (B862, SA-1171 K2). */
  DRIVER_VIA_DRIVERS_PAGE: "DRIVER_VIA_DRIVERS_PAGE",
  /** 409 from PATCH /users/:id: the person is a driver with an open run, so their role cannot move off Driver yet. Nothing was written (B862, SA-1171 K4). */
  DRIVER_HAS_OPEN_RUN: "DRIVER_HAS_OPEN_RUN",
  /** 404 from the staff-refund routes (R-2, SA-1297): the business has no yearly payment on record to refund. Nothing was written. */
  STAFF_REFUND_NO_YEARLY_PAYMENT: "STAFF_REFUND_NO_YEARLY_PAYMENT",
  /** 409 from POST /platform-admin/tenants/:id/staff-refunds: the refund date is more than 14 days after the yearly payment (R-2, SA-1297). Nothing was written. */
  STAFF_REFUND_WINDOW_PASSED: "STAFF_REFUND_WINDOW_PASSED",
  /** 409 from POST /platform-admin/tenants/:id/staff-refunds: a staff refund is already recorded for this yearly payment; body carries the existing row's `createdAt`, `providerRef`, `actorName` and `refundDate` (R-2, SA-1297). */
  STAFF_REFUND_ALREADY_RECORDED: "STAFF_REFUND_ALREADY_RECORDED",
  /** 400 from a buyer's order edit, a CUSTOMER change request or a CUSTOMER order template: a line's piece total would pass BUYER_LINE_QTY_MAX (rise-only: a line already above it may stay). Body carries `productIds`. Nothing was written (B1386, SA-1285). */
  BUYER_LINE_QTY_OVER_MAX: "BUYER_LINE_QTY_OVER_MAX",
  /** 409 from the history-import upload (POST /legacy-import/batches/:id/files): this business already has a live (not removed, not failed) import batch holding a file with the same SHA-256. Body carries `batchId` of the live batch. Nothing was stored (SA-1338 guard 3, W-1437 A3). */
  LEGACY_IMPORT_DUPLICATE_FILE: "LEGACY_IMPORT_DUPLICATE_FILE",
  /** 404 from every history-import batch route: no batch with this id in this business (a foreign id answers the same). Nothing was read or written (SA-1507 R4, W-1437 A3). */
  LEGACY_IMPORT_BATCH_NOT_FOUND: "LEGACY_IMPORT_BATCH_NOT_FOUND",
  /** The history-import staging job refused to run: its tenant, batch or one-time token did not match, or the business takes no automated writes. Nothing was written (SA-1507 R5, W-1437 A3). */
  LEGACY_IMPORT_JOB_REFUSED: "LEGACY_IMPORT_JOB_REFUSED",
  /** 409 from the history-import routes: the batch is not in a state that allows this step (for example confirming a batch that is not staged, or adding a file to a batch that is parsing). Nothing was changed (W-1437 A3). */
  LEGACY_IMPORT_BATCH_STATE: "LEGACY_IMPORT_BATCH_STATE",
  /** 409 from POST /legacy-import/batches/:id/confirm: a document of this batch is also held by another live batch, so confirming would count it twice. Remove one batch first. Nothing was changed (T33 file half, W-1437 A3). */
  LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH: "LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH",
  /** 409 from POST /legacy-import/batches/:id/confirm: the batch staged no document, so there is nothing to confirm. Never shown as '0 imported' (W-1437 A3). */
  LEGACY_IMPORT_NOTHING_STAGED: "LEGACY_IMPORT_NOTHING_STAGED",
  /** 409 from POST /legacy-import/batches/:id/confirm: the batch holds an opening-items file, and opening balances are posted from opening items, never confirmed as history. Nothing was changed (IF-3b PR6). */
  LEGACY_IMPORT_OPENING_BATCH: "LEGACY_IMPORT_OPENING_BATCH",
  /** 400 from the history-import upload: no file, an empty file, or the batch already holds the maximum number of files. Nothing was stored (W-1437 A3). */
  LEGACY_IMPORT_FILE_INVALID: "LEGACY_IMPORT_FILE_INVALID",
  /** 400 from the open-items upload: the dates cannot decide their order (all days 12 or less, or the file is day-first while month-first was expected). Choose the order and upload again. Nothing was stored (W-1437 PR-2). */
  LEGACY_IMPORT_DATE_ORDER: "LEGACY_IMPORT_DATE_ORDER",
  /** 400 from the open-items upload: the dates contradict each other (some can only be day-first, others only month-first). Choosing an order cannot help; the file must be checked. Nothing was stored (W-1437 PR-2). */
  LEGACY_IMPORT_DATE_CONFLICT: "LEGACY_IMPORT_DATE_CONFLICT",
  /** 400 from POST /import/invoices (B1405): before any write the file was judged against what the importer reads (a recognised Invoice Status or a Balance Due per invoice, one set of invoice-level values, lines that fit the Total, a Quantity above zero, a readable Invoice Date). The body names the invoice and column in `problems`. Nothing was written. */
  IMPORT_INVOICE_FILE_REFUSED: "IMPORT_INVOICE_FILE_REFUSED",
  /** 409 from ExternalRefService.record: the source id is already confirmed onto a different record, so the binding is never moved. Nothing was written (T45, W-1437 A3). */
  LEGACY_IMPORT_COMMITTED_REF: "LEGACY_IMPORT_COMMITTED_REF",
  /** 400 from any write whose audit row needs a reason (its AUDIT_EVENT_REGISTRY row says `reason: "required"`) when the reason is blank. Nothing was changed (W-1504). */
  AUDIT_REASON_REQUIRED: "AUDIT_REASON_REQUIRED",
  /** 400 from POST /payment-review/keep (W-1491 P2): a "Not a duplicate" call whose targets span more than one duplicate group. Nothing was stored. */
  REVIEW_GROUP_TOO_WIDE: "REVIEW_GROUP_TOO_WIDE",
  /** 409 from POST /invoices (IF-1a): this Idempotency-Key already created a DIFFERENT invoice (the key's first call landed). Nothing was written. */
  INVOICE_CREATE_KEY_CONFLICT: "INVOICE_CREATE_KEY_CONFLICT",
  /** 410 from POST /invoices (IF-1a, R-635 M1): this Idempotency-Key created an invoice that has since been deleted, so there is nothing to replay. Nothing was written and no number was reserved; retry with a new key. */
  INVOICE_REPLAY_TARGET_REMOVED: "INVOICE_REPLAY_TARGET_REMOVED",
  /** 403 from PATCH /invoices/:id/terms (W-1487 item 22): only an admin may change an issued invoice's payment terms or due date. Nothing was written. */
  INVOICE_TERMS_ADMIN_ONLY: "INVOICE_TERMS_ADMIN_ONLY",
  /** 409 from PATCH /invoices/:id/note (W-3530): the private note is no longer the text the writer was looking at; the body's `note` is the one there now. Nothing was written. */
  INVOICE_NOTE_CHANGED: "INVOICE_NOTE_CHANGED",
  /** 400 from the Activity feed when the asked range is wider than AUDIT_ACTIVITY_DEFAULT_DAYS (30). The feed reads at most 30 days until a (tenantId, createdAt) index lands (W-1504 SA-Q7). */
  AUDIT_RANGE_TOO_WIDE: "AUDIT_RANGE_TOO_WIDE",
  /** 400 from bulk Set cost when one product appears twice in `items`: which cost wins is ambiguous, so nothing is written (W-1504 R-660). Send each product once. */
  SET_COST_DUPLICATE_PRODUCT: "SET_COST_DUPLICATE_PRODUCT",
  /** 409 from POST /recurring-invoices/:id/run (W-2594): the `nextRunAt` sent is no longer the period due (billed, or the schedule changed). Nothing was claimed or written; the body names the current `nextRunAt`. */
  RECURRING_PERIOD_CHANGED: "RECURRING_PERIOD_CHANGED",
  /** 409 from POST /vendor-bills (W-3004): this Idempotency-Key already created a DIFFERENT bill. Nothing was written. */
  VENDOR_BILL_KEY_CONFLICT: "VENDOR_BILL_KEY_CONFLICT",
  /** 410 from POST /vendor-bills (W-3004): the bill this Idempotency-Key created has been deleted or voided. Nothing was written. */
  VENDOR_BILL_REPLAY_TARGET_REMOVED: "VENDOR_BILL_REPLAY_TARGET_REMOVED",
  /** 409 from POST /bookkeeping/expenses (W-3004): this Idempotency-Key already created a DIFFERENT expense. Nothing was written. */
  EXPENSE_KEY_CONFLICT: "EXPENSE_KEY_CONFLICT",
  /** 410 from POST /bookkeeping/expenses (W-3004): the expense this Idempotency-Key created has been deleted. Nothing was written. */
  EXPENSE_REPLAY_TARGET_REMOVED: "EXPENSE_REPLAY_TARGET_REMOVED",
  /** 409 from the two supplier-payment routes (W-3005): this Idempotency-Key already saved a DIFFERENT payment. Nothing was written. */
  SUPPLIER_PAYMENT_KEY_CONFLICT: "SUPPLIER_PAYMENT_KEY_CONFLICT",
  /** 410 from the two supplier-payment routes (W-3005): the payment this Idempotency-Key saved has been removed from its bills. Nothing was written. */
  SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED: "SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED",
  /** 409 from POST /vendor-bills/:id/receive (W-2018): nothing is left to receive. Nothing was written. */
  VENDOR_BILL_ALREADY_RECEIVED: "VENDOR_BILL_ALREADY_RECEIVED",
  /** 409 from the same route: this Idempotency-Key already received a DIFFERENT delivery. Nothing was written. */
  VENDOR_BILL_RECEIVE_KEY_CONFLICT: "VENDOR_BILL_RECEIVE_KEY_CONFLICT",
  /** 410 from the same route: the receipt this key saved has since been reverted or voided. Nothing was written. */
  VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED: "VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED",
  /** 409 from the estimate, repeating-invoice and agent-payout creates (W-3715): this Idempotency-Key already saved a DIFFERENT one; the body names it. Nothing was written. */
  CREATE_KEY_CONFLICT: "CREATE_KEY_CONFLICT",
  /** 410 from the same creates (W-3715): what this Idempotency-Key saved has since been removed. Nothing was written. */
  CREATE_REPLAY_TARGET_REMOVED: "CREATE_REPLAY_TARGET_REMOVED",
} as const;

/** The `flag` of a PLAN_GATE body that gates a count (a meter), not a feature flag. Not an error code. */
export const PLAN_GATE_FLAG_KEYS = {
  METER_CUSTOMERS: "meter.customers",
} as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

export const API_ERROR_CODE_VALUES = Object.values(API_ERROR_CODES) as readonly ApiErrorCode[];

/** The closed set of credit-note refusal codes (#2648/#2848): the UI maps each to fixed copy. */
export const CREDIT_NOTE_ERROR_CODES = [
  API_ERROR_CODES.CREDIT_NOTE_VOID_NOT_EDITABLE,
  API_ERROR_CODES.CREDIT_NOTE_RETURN_BACKED,
  API_ERROR_CODES.CREDIT_NOTE_CREDIT_CONSUMED,
  API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM,
  API_ERROR_CODES.CREDIT_NOTE_SOURCE_GONE,
  API_ERROR_CODES.CREDIT_NOTE_NO_SOURCE_CAP,
  API_ERROR_CODES.CREDIT_NOTE_CHANGED_CONCURRENTLY,
  API_ERROR_CODES.CREDIT_NOTE_KEY_REUSED,
  API_ERROR_CODES.CREDIT_NOTE_KEY_REQUIRED,
  API_ERROR_CODES.CREDIT_NOTE_EXPIRY_PAST,
  API_ERROR_CODES.CREDIT_NOTE_EXPIRY_NOT_EDITABLE,
  API_ERROR_CODES.CREDIT_NOTE_LINES_REQUIRED,
  API_ERROR_CODES.CREDIT_NOTE_LINE_INVALID,
  API_ERROR_CODES.CREDIT_NOTE_UNAVAILABLE,
  API_ERROR_CODES.CREDIT_NOTE_NOT_APPLICABLE,
  API_ERROR_CODES.CREDIT_NOTE_EXPIRED,
  API_ERROR_CODES.CREDIT_NOTE_CUSTOMER_MISMATCH,
  API_ERROR_CODES.CREDIT_NOTE_INVOICE_NOT_APPLICABLE,
  API_ERROR_CODES.CREDIT_NOTE_NOTHING_TO_APPLY,
] as const;

export type CreditNoteErrorCode = (typeof CREDIT_NOTE_ERROR_CODES)[number];

/**
 * B1135: the one sentence for an order that is with the carrier (its lines are frozen, SA-696). Web and
 * mobile import it from here. The API cannot value-import this package at runtime, so it keeps a literal
 * copy (`SHIPPED_ORDER_MESSAGE`, apps/api/src/orders/order-carrier-guard.ts), pinned byte-equal to this
 * one by apps/api/src/common/shipped-order-message-parity.spec.ts.
 */
export const SHIPPED_ORDER_MESSAGE =
  "This order has already shipped. Contact the seller for changes.";

/**
 * SA-995: the 409 FILING_STALE sentence (a filing whose figures no longer match the ledger refuses to lock). Web and
 * mobile show it by code; the API keeps a literal copy in regulated-filing.service.ts, pinned byte-equal by
 * apps/api/src/regulated/filing-stale-message-parity.spec.ts.
 */
export const FILING_STALE_COPY =
  "Sales were added to this period after the filing was generated. Regenerate the filing, check it, then lock it.";

/**
 * SA-814g: the 409 INVOICE_TAX_STATE_STALE body carries `path`, the kind of invoice that refused: an
 * order-linked DRAFT, a manual DRAFT, or an ISSUED invoice (whichever recompute asked: lines save, discount /
 * shipping, price adjustment). Web and mobile pick their copy from it; the API keeps a literal copy
 * (`TAX_STATE_STALE_COPY`, apps/api/src/invoices/stored-tax-state.ts) pinned byte-equal by
 * apps/api/src/common/invoice-tax-state-copy-parity.spec.ts.
 */
export const INVOICE_TAX_STATE_STALE_PATH_VALUES = [
  "DRAFT_ORDER",
  "DRAFT_MANUAL",
  "ISSUED",
] as const;
export type InvoiceTaxStateStalePath = (typeof INVOICE_TAX_STATE_STALE_PATH_VALUES)[number];

export const INVOICE_TAX_STATE_STALE_COPY: Record<InvoiceTaxStateStalePath, string> = {
  DRAFT_ORDER:
    "This draft's tax was saved by an older version and can't be recalculated safely. Create it again from the order, or contact support.",
  DRAFT_MANUAL:
    "This draft's tax was saved by an older version and can't be recalculated safely. Create the draft again, or contact support.",
  ISSUED:
    "This invoice's stored tax can't be recalculated safely. Issue a credit memo or contact support.",
};

/**
 * SA-814d: why an unvoid is refused with 409 `ORDER_BILLING_CHANGED`. The body carries `reason` (a flat field, like
 * `CONCURRENT_UPDATE`'s) and clients pick the copy from it, never by matching the message. `OTHER_INVOICE`: another
 * live invoice bills part of the line (it wins when both apply). `LINE_REDUCED`: nothing else bills it, but the order
 * line now holds less than this invoice bills (or is cancelled, or is gone). The API keeps literal copies
 * (`apps/api/src/invoices/unvoid-billing-refusal.ts`), pinned equal by `unvoid-billing-refusal-parity.spec.ts`.
 */
export const ORDER_BILLING_CHANGED_REASONS = {
  OTHER_INVOICE: "OTHER_INVOICE",
  LINE_REDUCED: "LINE_REDUCED",
} as const;

export type OrderBillingChangedReason =
  (typeof ORDER_BILLING_CHANGED_REASONS)[keyof typeof ORDER_BILLING_CHANGED_REASONS];

export const UNVOID_BILLING_COPY: Record<OrderBillingChangedReason, string> = {
  OTHER_INVOICE: "Another invoice now bills these items. Void it first.",
  LINE_REDUCED:
    "The order line now holds less than this invoice bills. Raise the order line, or create a new invoice from the order. If the order is cancelled, reopen it first.",
};

/**
 * SA-997: locking a filing is OFF until a sale that books into a locked period is routed to the current one (W-965).
 * The API refuses with 409 FILING_LOCK_NOT_READY before any read; web disables the control with this sentence. The API
 * keeps a literal copy (apps/api/src/regulated/filing-lock-ready.ts), pinned byte-equal and false-equal by
 * apps/api/src/regulated/filing-lock-ready.spec.ts.
 */
export const FILING_LOCK_READY = false;
export const FILING_LOCK_NOT_READY_COPY =
  "Locking a filing isn't available yet. You can still generate, check and download it.";

/** W-1797: the doors named in the `door` field of a 409 INVOICE_WRITTEN_OFF_LOCKED body (mirrors apps/api written-off-rule.ts). */
export type WrittenOffDoor =
  | "invoice-void"
  | "payment-void"
  | "payment-delete"
  | "payment-edit"
  | "bounce"
  | "bounce-fee"
  | "remove-credit"
  | "credit-note-void"
  | "order-cancel"
  | "reopen-stop"
  | "counter-void"
  | "return-cancel"
  | "unvoid"
  | "order-edit";
