import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { PATHS as INV1_ROWS } from "../invoices/testing/inv1-paths";

/**
 * units_v1 — structural proof about every code path that WRITES order or invoice lines. It replaces
 * the earlier literal-text pins (L-205: assert behaviour/structure, never scraped source text).
 *
 * How it works (TypeScript AST, no regex over source):
 *   1. INVENTORY  — every class method under apps/api/src that performs a write on an
 *      `orderItem`/`invoiceItem` delegate, or a nested `lineItems`/`items` `create|update|delete…`.
 *      The set must EQUAL the classification table below, both ways: a NEW writer fails until it is
 *      classified (and, if it can touch a unit-aware line, guarded or converted); a removed/renamed
 *      one fails until its row is dropped.
 *   2. CALL PROOF — a method classified GUARDED must contain a real CallExpression to the named
 *      guard function; SAFE_COPY must call `buildInvoiceItemData` (which copies the line's own
 *      snapshot); CONVERTED must call `resolveLineUnits`. AST calls, so a comment, a string or a
 *      renamed method cannot satisfy it.
 *   3. NULL-TENANT — the guard module and the unit CRUD service must never read `orderItem` /
 *      `invoiceItem` top-level: `forTenant()` scopes those by the ITEM's nullable tenantId, so a
 *      NULL-tenant line would be invisible. They read through the parent order/invoice relation.
 *
 * Converting a writer (steps 4b-2/4c) = change its row here to CONVERTED in the same PR.
 */
type Kind =
  | "GUARDED" // rewrites/merges existing lines — refuses a unit-aware line (needs the named call)
  | "SAFE_COPY" // copies a line's own snapshot via buildInvoiceItemData
  | "CONVERTED" // resolves the factor through resolveLineUnits
  | "PACK_ONLY_CREATE" // creates PACK lines only today (no DTO carries a unit); convert in 4b-2/4c
  | "DELETE_ONLY" // removes lines; cannot mis-price one
  | "FIELD_ONLY" // writes status / deliveredQty / invoicedQty / categoryTax — never factor or price
  | "SYNC_BACK" // invoice -> order back-sync, reachable for a unit-aware line only via a GUARDED path
  | "NOT_ORDER_INVOICE_LINE"; // a different model's `items` (estimate, PO, template, bill, return…)

interface Row {
  kind: Kind;
  why: string;
  needs?: string;
  /**
   * HYBRID rows only (units_v1 A1): additional named calls that must ALSO precede the first line
   * write. `updateOrderItems` is the one row that is neither purely GUARDED nor purely CONVERTED —
   * STAFF is converted (resolves + builds via `resolveLineUnits`), CUSTOMER/DRIVER stay refused by
   * the narrowed `assertOrderEditAllowed`. A plain CONVERTED row has no ordering requirement; a
   * HYBRID one is checked on BOTH its `needs` call and every `alsoNeeds` call.
   */
  alsoNeeds?: string[];
  /**
   * B297 (SA-098a) — an opt-in, per-row list of acceptable proofs that a method which creates a
   * line carrying `trackedCategoryId` also produces the rate trio (`categoryTaxType`/Rate/
   * PriceIncludesTax), rather than leaving it null. Any ONE entry satisfies it: a call to a
   * trio-deriving/copying helper (`categoryTaxSnapshotOf`, `copyCategoryTaxSnapshot`,
   * `buildInvoiceItemData`, `buildManualInvoiceLines`, `categoryTaxForLine`),
   * or — for a method that copies the trio inline rather than through a named helper — a direct
   * reference to the `categoryTaxType` field name (existence only, EXACTLY the same permissiveness
   * SAFE_COPY's own `needs` check already uses; not an ordering proof). Retires the file-count-pin
   * `category-tax-trio-callsites.spec.ts` guard's per-row job for the rows listed here — that guard
   * stays alive for its OTHER job (a global "no NEW categoryTaxAmount-writing site anywhere in
   * apps/api/src goes unnoticed" count pin), which this opt-in list does not replicate. Only rows
   * this session actually read and verified carry the field; an unmarked creator is not a claim
   * that it's fine — it is simply out of THIS round's audited scope.
   */
  trioVia?: string[];
  /**
   * SA-100 hardening — the explicit, reasoned escape hatch: a row whose line-write literally sets
   * `trackedCategoryId` (so the MANDATORY check below would otherwise demand `trioVia`) but never
   * legitimately needs the trio, e.g. a literal `trackedCategoryId: null` constant on a line that
   * can never be regulated. Required in place of `trioVia`, never both.
   */
  trioViaExempt?: string;
}

const G = "assertOrderEditAllowed";
const INVENTORY: Record<string, Row> = {
  // ── orders ──────────────────────────────────────────────────────────────────
  "orders/orders.service.ts::OrdersService.updateOrderItems": {
    kind: "CONVERTED",
    alsoNeeds: [G],
    why: "HYBRID (units_v1 A1): staff resolves+builds every unit-aware site via resolveLineUnits (resolved once, up front, into a map — unit-line-edit.ts); CUSTOMER/DRIVER stay refused by the narrowed assertOrderEditAllowed",
    trioVia: ["categoryTaxSnapshotOf"],
  },
  "orders/orders.service.ts::OrdersService.approveChangeRequestAtStop": {
    kind: "GUARDED",
    needs: "assertChangeTargetAllowed",
    why: "CHANGE_QTY/ADD_ITEM match by productId at the live pack",
    trioVia: ["categoryTaxSnapshotOf"],
  },
  "orders/order-merge-fold.ts::forceConsolidateCustomerImpl": {
    kind: "GUARDED",
    needs: "assertNoUnitAwareLines",
    why: "merge folds by productId",
    // SA-124 (Opus review of B776): `trioVia: ["buildMergeLineWrites"]` (this method's earlier
    // pin) passed even if the inline `categoryTaxType`/`categoryTaxRate`/`categoryPriceIncludesTax`
    // keys were deleted from THIS method's own create() literal — `references()` only checks
    // that the method mentions the name `buildMergeLineWrites` somewhere, not that the write
    // literal it applies actually carries the trio. Named on the STAMP itself instead
    // (`categoryTaxType`, a literal key AND a read of `write.data.categoryTaxType` in the
    // create() call below), same as `InvoicesService.duplicate`'s inline-copy row.
    trioVia: ["categoryTaxType"],
  },
  "orders/order-merge-fold.ts::mergeAllPendingForCustomerImpl": {
    kind: "GUARDED",
    needs: "isUnitAwareLine",
    why: "merge folds by productId; bails out when any candidate is unit-aware",
    // SA-124: see forceConsolidateCustomer's note — named on the stamp, not the caller.
    trioVia: ["categoryTaxType"],
  },
  "orders/orders.service.ts::OrdersService.create": {
    kind: "CONVERTED",
    why: "resolveLineUnits decides pack vs unit; buildUnitLine builds the unit line (4b-2b)",
    trioVia: ["categoryTaxSnapshotOf"],
  },
  // B297 PR3: moved out of OrdersService verbatim in shape; it now also stamps a NULL rate trio, once.
  "orders/recompute-line-category-taxes.ts::recomputeLineCategoryTaxes": {
    kind: "FIELD_ONLY",
    why: "categoryTaxAmount, plus the rate trio on a NULL-trio line (stamped once); prices at the line snapshot first",
  },
  // W-1850: the customer move re-stamps the display MSRP for the new customer.
  "invoices/invoice-customer-move.ts::InvoiceCustomerMove.restampMsrp": {
    kind: "FIELD_ONLY",
    why: "InvoiceItem.msrp only (a display snapshot, never billed); never a factor, quantity, price or tax",
  },
  // W-1909: a VOID move clears the old customer's restriction-override stamp before unvoid judges the new customer.
  // W-3620: so does the move of an undelivered order, on its own lines too, before delivery bills from them.
  "invoices/invoice-customer-move.ts::InvoiceCustomerMove.writeMove": {
    kind: "FIELD_ONLY",
    why: "the four restrictionOverride* stamp columns only (CLEARED_OVERRIDE_STAMP; VOID invoices and undelivered orders); never a factor, quantity, price or tax",
  },
  // B297 row 355: re-allocates a split product's BUY_N_GET_M free units across its lines after an edit.
  "orders/settle-split-free-units.ts::settleSplitFreeUnits": {
    kind: "FIELD_ONLY",
    why: "promoFreeUnits and the subtotal it implies (computeLineSubtotal); never a factor, quantity or unit price",
  },
  // W-1187: the display order only. Both write `position` and nothing else; neither touches a factor, a quantity or a price.
  "orders/line-position.ts::densifyOrderLines": {
    kind: "FIELD_ONLY",
    why: "position only: fills NULL and duplicate slots to dense 0..n-1 in the order the lines already read; never reorders",
  },
  "orders/line-position.ts::restampKeptLines": {
    kind: "FIELD_ONLY",
    why: "position only: a buyer or driver replace re-stamps the rows it never deleted to the slot the plan gives them",
  },
  "orders/order-line-order.ts::reorderOrderLines": {
    kind: "FIELD_ONLY",
    why: "position only: the caller's arrangement of an order's lines (W-1187 D5); never a factor, quantity or price",
  },
  // SA-762r F1: the cancel's line status flip, moved verbatim out of changeStatus into the shared unwind.
  "orders/order-cancel-tx.ts::cancelOrderInTx": {
    kind: "FIELD_ONLY",
    why: "line status flips (CANCELLED); never factor or price",
  },
  // SA-762r: the counter-sale void zeroes deliveredQty on unevidenced lines before it cancels.
  "orders/delivered-stamp.ts::clearUnevidencedDelivered": {
    kind: "FIELD_ONLY",
    why: "deliveredQty reset to 0 on lines with no delivery evidence",
  },
  // SA-763r: a DELIVERED write / edit books what left, on lines with no delivery evidence.
  "orders/delivered-stamp.ts::stampDeliveredInFull": {
    kind: "FIELD_ONLY",
    why: "deliveredQty raised on lines with no delivery evidence; never factor or price",
  },
  // W-3626: a voided sale coming back.
  "orders/delivered-stamp.ts::markSaleDelivered": {
    kind: "FIELD_ONLY",
    why: "deliveredQty back to the count the void recorded; never factor or price",
  },
  // W-2653: a charge added to a delivered sale counts as delivered.
  "orders/delivered-stamp.ts::stampAddedCharges": {
    kind: "FIELD_ONLY",
    why: "deliveredQty = qty on the product-less lines a sale edit just added; never factor or price",
  },
  // W-2846: a full-list save that keeps its invoices puts each line's billed count on the line that replaced it.
  "orders/note-alone.ts::saveNotesAlone": {
    kind: "FIELD_ONLY",
    why: "a line's notes only, under the order row lock (lockEditedOrder); never factor or price",
  },
  "orders/typed-prices.ts::stampTypedPrices": {
    kind: "FIELD_ONLY",
    why: "W-3965: pricedAt, when the price was chosen; W-4009 clears a box left on a bare count, sets none",
  },
  "orders/held-short-counts.ts::carryBilledCounts": {
    kind: "FIELD_ONLY",
    why: "invoicedQty carried onto a re-created line; never factor or price",
  },
  // Row 587 (SA-833): PD -> DELIVERED completes office-evidenced lines to their qty.
  "orders/office-evidence-completion.ts::completeOfficeEvidencedLines": {
    kind: "FIELD_ONLY",
    why: "deliveredQty raised to qty on office-evidenced lines at a DELIVERED write; never factor or price",
  },
  "orders/orders.service.ts::OrdersService.reopenOrder": {
    kind: "FIELD_ONLY",
    why: "line status flips",
  },
  "orders/orders.service.ts::OrdersService.deleteOrder": {
    kind: "DELETE_ONLY",
    why: "removes the order's lines",
  },
  "orders/order-delete-invoices.ts::teardownOrderInvoicesInTx": {
    kind: "DELETE_ONLY",
    why: "removes the order's invoice lines (moved verbatim out of deleteOrder, W-1503 K0)",
  },
  "order-templates/order-templates.service.ts::OrderTemplatesService.createOrderFromTemplate": {
    kind: "PACK_ONLY_CREATE",
    why: "OrderTemplateItem has no unit column; creates pack lines",
    trioVia: ["categoryTaxSnapshotOf"],
  },
  "routes/routes.service.ts::RoutesService.completeStop": {
    kind: "FIELD_ONLY",
    why: "deliveredQty verbatim",
  },
  "routes/routes.service.ts::RoutesService.completeWithPayment": {
    kind: "FIELD_ONLY",
    why: "deliveredQty verbatim",
  },
  "routes/routes.service.ts::RoutesService.reopenStop": {
    kind: "FIELD_ONLY",
    why: "resets status/deliveredQty",
  },
  // ── invoices ────────────────────────────────────────────────────────────────
  "invoices/invoices.service.ts::InvoicesService.update": {
    kind: "GUARDED",
    needs: "assertInvoiceRewriteAllowed",
    why: "delete-and-recreate re-split at the live pack; VU-4a (D3): an order-less DRAFT edit also resolves a unit line via resolveLineUnits in update() itself, and still calls the back-sync only behind this guard",
    // IF-2p: update() builds its lines through planEditedLines (invoice-edit-figures.ts), which calls buildEditedLines.
    trioVia: ["planEditedLines"],
  },
  "invoices/invoices.service.ts::InvoicesService.duplicate": {
    kind: "GUARDED",
    needs: "assertNoUnitAwareLines",
    why: "the copy drops unitLabel/unitsPerBox",
    // Copies the trio inline (verbatim, `categoryTaxType: (i as any).categoryTaxType ?? null`) —
    // no named helper call to point at.
    trioVia: ["categoryTaxType"],
  },
  "invoices/invoices.service.ts::InvoicesService.applyPriceAdjustment": {
    kind: "GUARDED",
    needs: "assertNoUnitAwareLines",
    why: "bulk scope keys a price by productId",
    // Re-derives categoryTaxAmount for an EXISTING line's new price — never touches the trio
    // fields (a price-only adjustment must preserve them, not a creator).
  },
  "invoices/invoices.service.ts::InvoicesService.create": {
    kind: "CONVERTED",
    why: "resolveLineUnits per item; buildManualInvoiceLines builds the unit line (4c-1)",
    trioVia: ["buildManualInvoiceLines"],
  },
  "invoices/invoices.service.ts::InvoicesService.createSplitInvoices": {
    kind: "SAFE_COPY",
    needs: "buildInvoiceItemData",
    why: "copies the order line via the shared builder",
    trioVia: ["buildInvoiceItemData"],
  },
  "invoices/invoices.service.ts::InvoicesService.reconcileOrderDraftInvoiceLocked": {
    kind: "SAFE_COPY",
    needs: "buildInvoiceItemData",
    why: "copies via the shared builder",
    trioVia: ["buildInvoiceItemData"],
  },
  "invoices/invoices.service.ts::InvoicesService.rebuildSiblingDrafts": {
    kind: "SAFE_COPY",
    needs: "buildInvoiceItemData",
    why: "copies via the shared builder",
    trioVia: ["buildInvoiceItemData"],
  },
  "invoices/invoices.service.ts::InvoicesService.createPartialFromOrder": {
    kind: "SAFE_COPY",
    needs: "buildInvoiceItemData",
    why: "copies via the shared builder",
    trioVia: ["buildInvoiceItemData"],
  },
  // R-1711 PR-1: moved to order-backsync.ts (an exported module function; the service keeps a delegate)
  "invoices/order-backsync.ts::recomputeOrderFromInvoices": {
    kind: "SYNC_BACK",
    why: "reachable for a unit-aware line only through invoices.update (guarded) or a single-invoice re-price (multiplier from the line itself)",
    // Row 373 (closes B767 / B835): its CREATE carries the category, subcategory and rate trio from the invoice
    // line (the source line's own snapshot), via copyCategoryTaxSnapshot.
    trioVia: ["copyCategoryTaxSnapshot"],
  },
  // B1659 C1: Update from order. Its one back-sync caller is the deps bag InvoicesService.fromOrderDeps binds; the
  // draft-invoice rewrite guard (own unit rows and the order's) runs through deps before the first write and the back-sync.
  "invoices/update-from-order.ts::UpdateFromOrderService.write": {
    kind: "GUARDED",
    needs: "assertRewriteAllowed",
    why: "deletes and recreates draft lines and back-syncs onto the order; deps.assertRewriteAllowed (assertInvoiceRewriteAllowed) refuses a unit-aware line first; new lines are copied by the shared builder",
  },
  "invoices/invoices.service.ts::InvoicesService.resyncOrderInvoicesForEdit": {
    kind: "FIELD_ONLY",
    why: "invoicedQty bookkeeping",
  },
  "invoices/invoices.service.ts::InvoicesService.adjustInvoicedQtyForInvoice": {
    kind: "FIELD_ONLY",
    why: "invoicedQty only",
  },
  // hygiene C1b: moved to invoice-payments.ts (exported module function; the service keeps a delegate)
  "invoices/invoice-payments.ts::setCheckStatus": {
    kind: "FIELD_ONLY",
    why: "adds a product-less NSF fee line",
  },
  "invoices/invoices.service.ts::InvoicesService.deleteInvoice": {
    kind: "DELETE_ONLY",
    why: "removes the invoice's lines",
  },
  "estimates/estimates.service.ts::EstimatesService.convertToInvoice": {
    kind: "CONVERTED",
    why: "unit-aware estimate lines are refused pre-flight (assertNoUnitAwareLines) before reserveNext; convertToInvoice stays CONVERTED — it still calls resolveLineUnits per line inside the tx, and buildManualInvoiceLines builds the invoice lines (B659)",
  },
  "import/import.service.ts::ImportService.importInvoices": {
    kind: "PACK_ONLY_CREATE",
    why: "flat qty x unitPrice import",
  },
  // ── deletes elsewhere ───────────────────────────────────────────────────────
  "customers/customers.service.ts::CustomersService.deleteCustomer": {
    kind: "DELETE_ONLY",
    why: "customer purge",
  },
  "customers/customers.service.ts::CustomersService.deleteAllCustomers": {
    kind: "DELETE_ONLY",
    why: "customer purge",
  },
  "customers/customers.service.ts::CustomersService.runImportedCustomersCleanup": {
    kind: "DELETE_ONLY",
    why: "customer purge",
  },
  "system-config/settings.controller.ts::SettingsController.clearFinancialData": {
    kind: "DELETE_ONLY",
    why: "financial reset",
  },
  // ── other models that also call their relation `items` ──────────────────────
  "bookkeeping/bookkeeping.service.ts::BookkeepingService.createExpense": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "expense lineItems",
  },
  "estimates/estimates.service.ts::EstimatesService.create": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "EstimateItem",
  },
  "inventory/inventory.service.ts::InventoryService.createPurchaseOrder": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "PurchaseOrderItem",
  },
  "inventory/inventory.service.ts::InventoryService.updatePurchaseOrder": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "PurchaseOrderItem",
  },
  "inventory/inventory.service.ts::InventoryService.createDraftPurchaseOrderInTx": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "PurchaseOrderItem",
  },
  "order-templates/order-templates.service.ts::OrderTemplatesService.create": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "OrderTemplateItem",
  },
  "order-templates/order-templates.service.ts::OrderTemplatesService.update": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "OrderTemplateItem",
  },
  "recurring-invoices/recurring-invoices.service.ts::RecurringInvoicesService.create": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "RecurringInvoiceItem",
  },
  "recurring-invoices/recurring-invoices.service.ts::RecurringInvoicesService.update": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "RecurringInvoiceItem",
  },
  "returns/inline-returns.service.ts::InlineReturnsService.captureInTx": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "ReturnItem",
  },
  "returns/returns.service.ts::ReturnsService.create": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "ReturnItem",
  },
  "vendor-bills/vendor-bills.service.ts::VendorBillsService.create": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "VendorBillItem",
  },
  "vendor-bills/vendor-bills.service.ts::VendorBillsService.update": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "VendorBillItem",
  },
  "vendor-bills/vendor-bills.service.ts::VendorBillsService.receiveUnlessReplayed": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "VendorBillItem",
  },
  "vendor-bills/vendor-bills.service.ts::VendorBillsService.revertToDraft": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "VendorBillItem",
  },
  "vendor-bills/vendor-bills.service.ts::VendorBillsService.delete": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "VendorBillItem: AP bill line delete only: no qty/unit/price write, no sellable product added",
  },
  "vendor-bills/vendor-bills.service.ts::VendorBillsService.bulkDelete": {
    kind: "NOT_ORDER_INVOICE_LINE",
    why: "VendorBillItem: AP bill line delete only: no qty/unit/price write, no sellable product added",
  },
};

/** Methods that are not writers but decide merge targets / roll lines forward: they must guard too. */
const GUARD_SITES: Array<{ key: string; needs: string }> = [
  {
    key: "orders/orders.service.ts::OrdersService.findActiveOrder",
    needs: "ORDER_HAS_NO_UNIT_AWARE_LINE",
  },
  {
    key: "orders/change-requests.service.ts::ChangeRequestsService.approveNextDelivery",
    needs: "assertNoUnitAwareLines",
  },
];

// ─── scanner (exported shape kept tiny; exercised on inline source below) ─────────────────────
const WRITE_OPS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "delete",
  "deleteMany",
  "upsert",
]);
const READ_OPS = new Set([
  "findMany",
  "findFirst",
  "findUnique",
  "findFirstOrThrow",
  "findUniqueOrThrow",
  "count",
  "aggregate",
  "groupBy",
]);
const LINE_TABLES = new Set(["orderItem", "invoiceItem"]);
const NESTED_RELATIONS = new Set(["lineItems", "items"]);
const NESTED_OPS = new Set([
  "create",
  "createMany",
  "deleteMany",
  "delete",
  "update",
  "updateMany",
  "upsert",
  "set",
]);

const parse = (name: string, text: string) =>
  ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);

type WriterNode = ts.MethodDeclaration | ts.FunctionDeclaration;

function classMethods(sf: ts.SourceFile): Map<string, ts.MethodDeclaration> {
  const out = new Map<string, ts.MethodDeclaration>();
  const visit = (n: ts.Node) => {
    if (ts.isClassDeclaration(n) && n.name) {
      for (const m of n.members) {
        if (ts.isMethodDeclaration(m) && m.name) out.set(`${n.name.text}.${m.name.getText(sf)}`, m);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * SA-762r: exported top-level FUNCTIONS. An extraction such as order-cancel-tx.ts moves a class method's line write into
 * one, and a class-method-only scan silently lost it (the row for the method went stale, the write went unclassified).
 * Files listed in FREE_WRITER_FILES are scanned for their exported functions too, keyed `file::functionName`; the
 * inventory then proves each such row exists. A free-function line writer in `orders/` that is neither listed nor in
 * KNOWN_UNSCANNED_FREE_WRITERS fails the baseline test below, so a NEW extraction cannot lose its writes again.
 */
const FREE_WRITER_FILES = [
  "orders/order-cancel-tx.ts",
  "orders/line-position.ts",
  "orders/order-line-order.ts",
  "orders/delivered-stamp.ts",
  "orders/held-short-counts.ts",
  "orders/note-alone.ts",
  "orders/typed-prices.ts",
  "orders/office-evidence-completion.ts",
  "orders/recompute-line-category-taxes.ts",
  "orders/settle-split-free-units.ts",
  "orders/order-delete-invoices.ts", // W-1503 K0: the order-delete invoice teardown, moved verbatim out of orders.service.ts
  "orders/order-merge-fold.ts", // SA-1162: the customer merge pair, moved verbatim out of orders.service.ts
  "invoices/invoice-payments.ts", // hygiene C1b: the payment write bodies (setCheckStatus's NSF line), moved verbatim out of invoices.service.ts
  "invoices/order-backsync.ts", // R-1711 PR-1: recomputeOrderFromInvoices, moved verbatim out of invoices.service.ts
];
/** Pre-existing free-function line writers under orders/ that predate this scan (shrink-only; classify one to remove it). */
const KNOWN_UNSCANNED_FREE_WRITERS = [
  "orders/line-composition.ts::syncLineCompositions",
  "orders/line-discounts.ts::refit",
  "orders/merge-lock-recheck.ts::deleteLoserGuarded",
  "orders/merge-unlisted-lines.ts::createUnlistedLoserLine",
  "orders/order-edit-composition.ts::restoreCarriedComposition",
  "orders/order-line-removal.ts::writeLineRemoval",
  "orders/order-line-removal.ts::writeLineUpdate",
  "orders/testing/merge-recheck.ts::pass",
  "orders/testing/units-fold-db-harness.ts::cleanupFoldTenants",
  "orders/unit-line-edit.ts::createUnitLine",
];

/**
 * The `data` keys of every direct `orderItem`/`invoiceItem` write inside `node` (a spread or a non-literal `data` reads
 * as "...", which no allow-list contains). Lets a FIELD_ONLY row of a free function PROVE it never writes a price.
 */
function lineWriteDataKeys(node: ts.Node): string[] {
  const keys = new Set<string>();
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      WRITE_OPS.has(n.expression.name.text) &&
      ts.isPropertyAccessExpression(n.expression.expression) &&
      LINE_TABLES.has(n.expression.expression.name.text)
    ) {
      const arg = n.arguments[0];
      const data =
        arg && ts.isObjectLiteralExpression(arg)
          ? arg.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "data")
          : undefined;
      const lit = data && ts.isPropertyAssignment(data) ? data.initializer : undefined;
      if (lit && ts.isObjectLiteralExpression(lit))
        for (const p of lit.properties)
          keys.add(
            ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)
              ? p.name.getText()
              : "...",
          );
      else keys.add("...");
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...keys].sort();
}

/**
 * The only line columns each FREE_WRITER_FILES FIELD_ONLY row may write (exact set: adding a price or a qty fails).
 * A GUARDED row of a listed file declares its full measured set (SA-1162), so a new column it writes fails the build.
 */
const FREE_WRITER_DATA_KEYS: Record<string, string[]> = {
  // R-1711 PR-1: moved to order-backsync.ts: the invoice -> order back-sync's update + create literals (measured set; a spread ("...") is the category-tax trio)
  "invoices/order-backsync.ts::recomputeOrderFromInvoices": [
    "...",
    "authorChannel",
    "boxes",
    "categoryTaxAmount",
    "invoicedQty",
    "lineDiscount",
    "orderId",
    "pieces",
    "position",
    "pricedAt",
    "productId",
    "promoFreeUnits",
    "qty",
    "restrictionOverrideAt",
    "restrictionOverrideBy",
    "restrictionOverrideReason",
    "restrictionOverrideRuleIds",
    "status",
    "subtotal",
    "trackedCategoryId",
    "trackedSubcategoryId",
    "unitPrice",
    "unitsPerBox",
  ],
  // hygiene C1b: moved to invoice-payments.ts: the product-less NSF fee line (measured set; a new column fails the build)
  "invoices/invoice-payments.ts::setCheckStatus": [
    "description",
    "discount",
    "invoiceId",
    "position",
    "qty",
    "subtotal",
    "systemKind",
    "taxRate",
    "unitPrice",
  ],
  "orders/order-cancel-tx.ts::cancelOrderInTx": ["deliveredQty", "status"],
  // W-1503 K0: a DELETE_ONLY row; its only line write is the invoice-line deleteMany (a `where`, no data column)
  "orders/order-delete-invoices.ts::teardownOrderInvoicesInTx": ["..."],
  "orders/delivered-stamp.ts::clearUnevidencedDelivered": ["deliveredQty"],
  "orders/delivered-stamp.ts::stampDeliveredInFull": ["deliveredQty"],
  "orders/delivered-stamp.ts::markSaleDelivered": ["deliveredQty"],
  "orders/delivered-stamp.ts::stampAddedCharges": ["deliveredQty"],
  "orders/held-short-counts.ts::carryBilledCounts": ["invoicedQty"],
  "orders/note-alone.ts::saveNotesAlone": ["notes"],
  "orders/typed-prices.ts::stampTypedPrices": ["pricedAt", "unitsPerBox"],
  "orders/office-evidence-completion.ts::completeOfficeEvidencedLines": ["deliveredQty"],
  "orders/settle-split-free-units.ts::settleSplitFreeUnits": [
    "lineDiscount",
    "promoFreeUnits",
    "subtotal",
  ],
  "orders/line-position.ts::densifyOrderLines": ["position"],
  "orders/line-position.ts::restampKeptLines": ["position"],
  "orders/order-line-order.ts::reorderOrderLines": ["position"],
  // SA-1162: GUARDED rows of a listed file declare their full measured set (a new column they write fails the build)
  "orders/order-merge-fold.ts::mergeAllPendingForCustomerImpl": [
    "...",
    "authorChannel",
    "backorderedPieces",
    "boxes",
    "categoryPriceIncludesTax",
    "categoryTaxRate",
    "categoryTaxType",
    "lineDiscount",
    "notes",
    "orderId",
    "originalPrice",
    "overriddenBy",
    "overrideReason",
    "pieces",
    "position",
    "priceType",
    "pricedAt",
    "productId",
    "promoFreeUnits",
    "qty",
    "restrictionOverrideAt",
    "restrictionOverrideBy",
    "restrictionOverrideReason",
    "restrictionOverrideRuleIds",
    "status",
    "subtotal",
    "trackedCategoryId",
    "unitPrice",
    "unitsPerBox",
  ],
  "orders/order-merge-fold.ts::forceConsolidateCustomerImpl": [
    "...",
    "authorChannel",
    "backorderedPieces",
    "boxes",
    "categoryPriceIncludesTax",
    "categoryTaxRate",
    "categoryTaxType",
    "lineDiscount",
    "notes",
    "orderId",
    "originalPrice",
    "overriddenBy",
    "overrideReason",
    "pieces",
    "position",
    "priceType",
    "pricedAt",
    "productId",
    "promoFreeUnits",
    "qty",
    "restrictionOverrideAt",
    "restrictionOverrideBy",
    "restrictionOverrideReason",
    "restrictionOverrideRuleIds",
    "status",
    "subtotal",
    "trackedCategoryId",
    "unitPrice",
    "unitsPerBox",
  ],
  "orders/recompute-line-category-taxes.ts::recomputeLineCategoryTaxes": [
    "categoryPriceIncludesTax",
    "categoryTaxAmount",
    "categoryTaxRate",
    "categoryTaxType",
  ],
};

function exportedFunctions(sf: ts.SourceFile): Map<string, ts.FunctionDeclaration> {
  const out = new Map<string, ts.FunctionDeclaration>();
  for (const st of sf.statements) {
    if (
      ts.isFunctionDeclaration(st) &&
      st.name &&
      st.body &&
      st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      out.set(st.name.text, st);
  }
  return out;
}

/** Everything the inventory scans in one file: class methods, plus the exported functions of FREE_WRITER_FILES. */
function writerUnits(sf: ts.SourceFile, file: string): Map<string, WriterNode> {
  return new Map<string, WriterNode>([
    ...classMethods(sf),
    ...(FREE_WRITER_FILES.includes(file) ? exportedFunctions(sf) : []),
  ]);
}

/** Object literals an initializer can evaluate to: `{..}`, `c ? {..} : undefined`, `({..})`, `{..} as T`. */
function objectLiterals(e: ts.Expression): ts.ObjectLiteralExpression[] {
  if (ts.isObjectLiteralExpression(e)) return [e];
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e))
    return objectLiterals(e.expression);
  if (ts.isConditionalExpression(e))
    return [...objectLiterals(e.whenTrue), ...objectLiterals(e.whenFalse)];
  return [];
}

function lineWrites(node: ts.Node, sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const table = n.expression.expression;
      if (
        WRITE_OPS.has(n.expression.name.text) &&
        ts.isPropertyAccessExpression(table) &&
        LINE_TABLES.has(table.name.text)
      ) {
        hits.push(`${table.name.text}.${n.expression.name.text}`);
      }
    }
    if (ts.isPropertyAssignment(n) && NESTED_RELATIONS.has(n.name.getText(sf))) {
      for (const lit of objectLiterals(n.initializer)) {
        for (const p of lit.properties) {
          if (p.name && NESTED_OPS.has(p.name.getText(sf)))
            hits.push(`nested ${n.name.getText(sf)}.${p.name.getText(sf)}`);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...new Set(hits)];
}

/**
 * SA-100 hardening — every line-write's own `data:` object literal (a direct `x.orderItem.create/
 * update({ data: {...} })` call) that ALSO sets `key` as a property, i.e. "this write can touch a
 * regulated line." Backs the MANDATORY trioVia check below: a row that writes `trackedCategoryId`
 * has no excuse to skip declaring how it produces the trio.
 *
 * LIMIT (same class as this file's other documented limits): only DIRECT table calls are checked —
 * a nested `lineItems`/`items` relation write is invisible here, same as `lineWrites` already
 * documents for its own NULL-tenant blind spots. No currently-classified row relies on a
 * nested write to set `trackedCategoryId`, so this is a real, not theoretical, narrowing.
 */
function writeDataLiteralsWithKey(node: ts.Node, sf: ts.SourceFile, key: string): ts.Node[] {
  const hits: ts.Node[] = [];
  const hasKey = (lit: ts.ObjectLiteralExpression) =>
    lit.properties.some((p) => p.name && p.name.getText(sf) === key);
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const table = n.expression.expression;
      if (
        WRITE_OPS.has(n.expression.name.text) &&
        ts.isPropertyAccessExpression(table) &&
        LINE_TABLES.has(table.name.text)
      ) {
        const arg = n.arguments[0];
        const dataProp =
          arg && ts.isObjectLiteralExpression(arg)
            ? arg.properties.find(
                (p): p is ts.PropertyAssignment =>
                  ts.isPropertyAssignment(p) && p.name.getText(sf) === "data",
              )
            : undefined;
        if (dataProp && objectLiterals(dataProp.initializer).some(hasKey)) hits.push(n);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return hits;
}

const isFalseLiteral = (e: ts.Expression) => e.kind === ts.SyntaxKind.FalseKeyword;

/** True when `n` sits on a branch that can never run for real: `if (false)`, or a `catch` handler. */
function onDeadOrRecoveryBranch(n: ts.Node, stop: ts.Node): boolean {
  for (let c: ts.Node | undefined = n.parent; c && c !== stop; c = c.parent) {
    if (ts.isCatchClause(c)) return true;
    if (ts.isIfStatement(c) && isFalseLiteral(c.expression) && isWithin(n, c.thenStatement))
      return true;
  }
  return false;
}
const isWithin = (n: ts.Node, container: ts.Node) =>
  n.pos >= container.pos && n.end <= container.end;

/**
 * Source positions of every REAL call (or, when `callOnly` is false, reference — for filters passed
 * to `.some`) to `name` under `node`, on live branches. Never a comment or a string.
 */
function referencePositions(node: ts.Node, name: string, opts: { callOnly: boolean }): number[] {
  const pos: number[] = [];
  const visit = (n: ts.Node) => {
    let hit = false;
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      hit =
        (ts.isIdentifier(c) && c.text === name) ||
        (ts.isPropertyAccessExpression(c) && c.name.text === name);
    }
    if (!hit && !opts.callOnly) {
      hit =
        (ts.isIdentifier(n) && n.text === name) ||
        (ts.isPropertyAccessExpression(n) && n.name.text === name);
    }
    if (hit && !onDeadOrRecoveryBranch(n, node)) pos.push(n.getStart());
    ts.forEachChild(n, visit);
  };
  visit(node);
  return pos;
}
const references = (node: ts.Node, name: string, opts: { callOnly: boolean }) =>
  referencePositions(node, name, opts).length > 0;

/** Start of the first line-write inside `node` (a nested write is positioned at its relation key). */
function firstLineWritePos(node: ts.Node, sf: ts.SourceFile): number {
  let first = Number.POSITIVE_INFINITY;
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const table = n.expression.expression;
      if (
        WRITE_OPS.has(n.expression.name.text) &&
        ts.isPropertyAccessExpression(table) &&
        LINE_TABLES.has(table.name.text)
      ) {
        first = Math.min(first, n.getStart());
      }
    }
    if (ts.isPropertyAssignment(n) && NESTED_RELATIONS.has(n.name.getText(sf))) {
      for (const lit of objectLiterals(n.initializer)) {
        if (lit.properties.some((p) => p.name && NESTED_OPS.has(p.name.getText(sf))))
          first = Math.min(first, n.getStart());
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return first;
}

/** Top-level line-table READS (`x.orderItem.findMany(...)`) — the NULL-tenant blind spot. */
function topLevelLineReads(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const table = n.expression.expression;
      if (
        READ_OPS.has(n.expression.name.text) &&
        ts.isPropertyAccessExpression(table) &&
        LINE_TABLES.has(table.name.text)
      ) {
        hits.push(`${table.name.text}.${n.expression.name.text}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

const SRC = path.join(__dirname, "..");
function walk(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? walk(path.join(dir, e.name))
        : e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts")
          ? [path.join(dir, e.name)]
          : [],
    );
}
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");
const sourceFiles = new Map(walk(SRC).map((f) => [rel(f), parse(f, fs.readFileSync(f, "utf8"))]));

function scanAll(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [file, sf] of sourceFiles) {
    for (const [name, node] of writerUnits(sf, file)) {
      const hits = lineWrites(node, sf);
      if (hits.length) found.set(`${file}::${name}`, hits);
    }
  }
  return found;
}
const methodNode = (key: string): { node: WriterNode; sf: ts.SourceFile } => {
  const [file, name] = key.split("::");
  const sf = sourceFiles.get(file)!;
  const node = writerUnits(sf, file).get(name);
  if (!node) throw new Error(`method not found: ${key}`);
  return { node, sf };
};

describe("the scanner itself (so a silent no-match cannot pass the checks below)", () => {
  const src = `
    class A {
      writes() { this.prisma.orderItem.update({}); tx.invoiceItem.deleteMany({}); }
      nested() { return this.prisma.order.update({ data: { lineItems: { create: [] } } }); }
      other() { return this.prisma.order.update({ data: { notes: "x" } }); }
      reads() { return this.prisma.orderItem.findMany({}); }
      guarded() { unitAware.assertOrderEditAllowed(); }
      commented() { /* unitAware.assertOrderEditAllowed(); */ const s = "assertOrderEditAllowed("; }
      dead() { if (false) { unitAware.assertOrderEditAllowed(); } }
      recovery() { try { work(); } catch (e) { unitAware.assertOrderEditAllowed(); } }
      late() { this.prisma.orderItem.update({}); unitAware.assertOrderEditAllowed(); }
      cond(c) { return this.prisma.order.update({ data: { lineItems: c ? { create: [] } : undefined } }); }
      inlineTrio() { this.prisma.orderItem.create({ data: { trackedCategoryId: "cat-1", qty: 1 } }); }
      spreadTrio() { const write = { data: { trackedCategoryId: "cat-1" } }; this.prisma.orderItem.create({ data: { ...write.data } }); }
    }`;
  const sf = parse("inline.ts", src);
  const m = classMethods(sf);

  it("finds direct and nested line writes, and ignores reads and unrelated writes", () => {
    expect(lineWrites(m.get("A.writes")!, sf)).toEqual([
      "orderItem.update",
      "invoiceItem.deleteMany",
    ]);
    expect(lineWrites(m.get("A.nested")!, sf)).toEqual(["nested lineItems.create"]);
    expect(lineWrites(m.get("A.other")!, sf)).toEqual([]);
    expect(lineWrites(m.get("A.reads")!, sf)).toEqual([]);
    expect(topLevelLineReads(sf)).toEqual(["orderItem.findMany"]);
  });

  it("a conditional nested relation is still seen as a write", () => {
    expect(lineWrites(m.get("A.cond")!, sf)).toEqual(["nested lineItems.create"]);
  });

  it("a guard call in `if (false)` or a catch handler does not count, and ordering is measured", () => {
    expect(references(m.get("A.dead")!, "assertOrderEditAllowed", { callOnly: true })).toBe(false);
    expect(references(m.get("A.recovery")!, "assertOrderEditAllowed", { callOnly: true })).toBe(
      false,
    );
    const late = m.get("A.late")!;
    const guardAt = Math.min(
      ...referencePositions(late, "assertOrderEditAllowed", { callOnly: true }),
    );
    expect(guardAt).toBeGreaterThan(firstLineWritePos(late, sf)); // a late guard is detectable
  });

  it("a call proof needs a real call: comments and strings do not count", () => {
    expect(references(m.get("A.guarded")!, "assertOrderEditAllowed", { callOnly: true })).toBe(
      true,
    );
    expect(references(m.get("A.commented")!, "assertOrderEditAllowed", { callOnly: true })).toBe(
      false,
    );
  });

  it("SA-124: writeDataLiteralsWithKey detects an inline literal key but a spread hides it", () => {
    // The MANDATORY trioVia check's whole premise — deleting the actual trackedCategoryId
    // key must be visible to this detector; a `...write.data` spread carrying the SAME key
    // at runtime is invisible to it (a SpreadAssignment has no `.name`), which is exactly why
    // B776's merge-line-writes.ts create() calls were flattened to explicit inline keys.
    expect(writeDataLiteralsWithKey(m.get("A.inlineTrio")!, sf, "trackedCategoryId")).toHaveLength(
      1,
    );
    expect(writeDataLiteralsWithKey(m.get("A.spreadTrio")!, sf, "trackedCategoryId")).toHaveLength(
      0,
    );
  });

  it("the real tree yields a plausible inventory (not zero)", () => {
    expect(scanAll().size).toBeGreaterThan(40);
  });
});

/** Class methods that only BIND the back-sync into a deps bag (never write a line themselves): bound name to the real caller. */
const BACKSYNC_BINDERS: Record<string, { caller: string; call: string }> = {
  "invoices/invoices.service.ts::InvoicesService.fromOrderDeps": {
    caller: "invoices/update-from-order.ts::UpdateFromOrderService.write",
    call: "backSync",
  },
};

describe("every order/invoice line writer is classified (units_v1)", () => {
  it("the inventory equals the classification table, both directions", () => {
    const scanned = [...scanAll().keys()].sort();
    const classified = Object.keys(INVENTORY).sort();
    expect({ unclassifiedWriters: scanned.filter((k) => !INVENTORY[k]) }).toEqual({
      unclassifiedWriters: [],
    });
    expect({ staleRows: classified.filter((k) => !scanned.includes(k)) }).toEqual({
      staleRows: [],
    });
  });

  it("free-function line writers under orders/ are the listed files' or the shrink-only known baseline (a new extraction cannot lose its writes)", () => {
    const free: string[] = [];
    for (const [file, sf] of sourceFiles) {
      if (!file.startsWith("orders/") || FREE_WRITER_FILES.includes(file)) continue;
      for (const [name, node] of exportedFunctions(sf))
        if (lineWrites(node, sf).length > 0) free.push(`${file}::${name}`);
    }
    expect(free.sort()).toEqual([...KNOWN_UNSCANNED_FREE_WRITERS].sort());
    // the listed files exist and are really scanned: each is represented in the inventory
    for (const f of FREE_WRITER_FILES)
      expect(Object.keys(INVENTORY).some((k) => k.startsWith(`${f}::`))).toBe(true);
  });

  it("the free-function FIELD_ONLY rows write only their declared columns (no price, qty or factor)", () => {
    const got: Record<string, string[]> = {};
    for (const key of Object.keys(FREE_WRITER_DATA_KEYS)) {
      const { node } = methodNode(key);
      got[key] = lineWriteDataKeys(node);
    }
    expect(got).toEqual(FREE_WRITER_DATA_KEYS);
    // every inventoried row of a FREE_WRITER_FILES file has a declared column set (a new function cannot skip it)
    const freeRows = Object.keys(INVENTORY).filter((k) =>
      FREE_WRITER_FILES.includes(k.split("::")[0]),
    );
    expect(freeRows.sort()).toEqual(Object.keys(FREE_WRITER_DATA_KEYS).sort());
  });

  it("GUARDED / SAFE_COPY / CONVERTED writers really call what their row says, BEFORE their first line write (AST, not text)", () => {
    const failures: string[] = [];
    for (const [key, row] of Object.entries(INVENTORY)) {
      const needs = row.kind === "CONVERTED" ? "resolveLineUnits" : row.needs;
      if (!["GUARDED", "SAFE_COPY", "CONVERTED"].includes(row.kind)) continue;
      const { node, sf } = methodNode(key);
      // `isUnitAwareLine` is used as a filter reference (passed to .some), not called directly.
      const positions = referencePositions(node, needs!, { callOnly: needs !== "isUnitAwareLine" });
      if (positions.length === 0) {
        failures.push(`${key} does not call ${needs}`);
        continue;
      }
      // SAFE_COPY calls the builder while writing; GUARDED and a HYBRID CONVERTED row (alsoNeeds)
      // must dominate the first write on BOTH their own call and every alsoNeeds call.
      const firstWrite = firstLineWritePos(node, sf);
      const isHybrid = (row.alsoNeeds?.length ?? 0) > 0;
      if ((row.kind === "GUARDED" || isHybrid) && Math.min(...positions) > firstWrite) {
        failures.push(`${key} calls ${needs} only AFTER its first line write`);
      }
      for (const also of row.alsoNeeds ?? []) {
        const alsoPositions = referencePositions(node, also, { callOnly: true });
        if (alsoPositions.length === 0) {
          failures.push(`${key} does not call ${also}`);
        } else if (Math.min(...alsoPositions) > firstWrite) {
          failures.push(`${key} calls ${also} only AFTER its first line write`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("B297 (SA-098a): every trioVia-marked row really references what it claims (AST, not text)", () => {
    const failures: string[] = [];
    for (const [key, row] of Object.entries(INVENTORY)) {
      if (!row.trioVia || row.trioVia.length === 0) continue;
      const { node } = methodNode(key);
      const satisfied = row.trioVia.some((name) => references(node, name, { callOnly: false }));
      if (!satisfied) {
        failures.push(`${key} references none of: ${row.trioVia.join(", ")}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("SA-100: trioVia is MANDATORY (or an explicit, reasoned trioViaExempt) for any row whose line-write literally sets trackedCategoryId", () => {
    const failures: string[] = [];
    for (const [key, row] of Object.entries(INVENTORY)) {
      const { node, sf } = methodNode(key);
      const setters = writeDataLiteralsWithKey(node, sf, "trackedCategoryId");
      if (setters.length === 0) continue;
      if (row.trioViaExempt) continue;
      if (!row.trioVia || row.trioVia.length === 0) {
        failures.push(`${key} writes trackedCategoryId but declares no trioVia or trioViaExempt`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("every caller of the invoice->order back-sync is a GUARDED method and its guard precedes the call", () => {
    const failures: string[] = [];
    let callers = 0;
    for (const [file, sf] of sourceFiles) {
      for (const [name, node] of writerUnits(sf, file)) {
        const calls = referencePositions(node, "recomputeOrderFromInvoices", { callOnly: true });
        if (
          calls.length === 0 ||
          name === "InvoicesService.recomputeOrderFromInvoices" || // the delegate
          (file === "invoices/order-backsync.ts" && name === "recomputeOrderFromInvoices") // its advisory re-entry
        )
          continue;
        callers++;
        const bound = BACKSYNC_BINDERS[`${file}::${name}`];
        if (bound) {
          // a deps-bag binder only names the back-sync; the real caller must be GUARDED and guard first
          const row = INVENTORY[bound.caller];
          const { node: real } = methodNode(bound.caller);
          const at = referencePositions(real, bound.call, { callOnly: true });
          const guardAt = referencePositions(real, row?.needs ?? "", { callOnly: true });
          if (row?.kind !== "GUARDED" || at.length === 0 || guardAt.length === 0)
            failures.push(`${bound.caller} is not a GUARDED caller of the bound back-sync`);
          else if (Math.min(...guardAt) > Math.min(...at))
            failures.push(`${bound.caller} runs the back-sync before its guard`);
          continue;
        }
        const key = `${file}::${name}`;
        const row = INVENTORY[key];
        if (!row || row.kind !== "GUARDED") {
          failures.push(`${key} calls recomputeOrderFromInvoices but is not a GUARDED writer`);
          continue;
        }
        const guardAt = Math.min(...referencePositions(node, row.needs!, { callOnly: true }));
        if (guardAt > Math.min(...calls))
          failures.push(`${key} runs the back-sync before its guard`);
      }
    }
    expect(callers).toBeGreaterThan(0); // the scan really found the callers
    expect(failures).toEqual([]);
  });

  it("the merge-target and next-delivery paths (not writers) still apply the guard", () => {
    const failures: string[] = [];
    for (const { key, needs } of GUARD_SITES) {
      const { node } = methodNode(key);
      if (!references(node, needs, { callOnly: needs !== "ORDER_HAS_NO_UNIT_AWARE_LINE" }))
        failures.push(`${key} misses ${needs}`);
    }
    expect(failures).toEqual([]);
  });

  it("pack-only creators are the ONLY unguarded origins — none may gain a unit input without becoming CONVERTED", () => {
    // A PACK_ONLY_CREATE method that starts to read `unitLabel` from its input is an origin of
    // unit-aware lines and must move to CONVERTED (call resolveLineUnits) in the same PR.
    const offenders = Object.entries(INVENTORY)
      .filter(([, r]) => r.kind === "PACK_ONLY_CREATE")
      .filter(([k]) => references(methodNode(k).node, "unitLabel", { callOnly: false }))
      .map(([k]) => k);
    expect(offenders).toEqual([]);
  });
});

// Scope, deliberately: this invariant covers ONLY the guard module and the unit CRUD service. Other
// services still read the line tables top-level (invoices.service recompute sums, products.service's
// delete guard, analytics…) — a pre-existing blind spot whose real close-out is the owner-ruled
// NOT NULL migration on Order/Invoice/OrderItem/InvoiceItem.tenantId, not a per-callsite rewrite.
describe("NULL-tenant blind spot: guards read lines through the parent, never top-level", () => {
  it.each(["orders/unit-aware-guard.ts", "products/product-units.service.ts"])(
    "%s never reads orderItem/invoiceItem top-level",
    (file) => {
      expect(topLevelLineReads(sourceFiles.get(file)!)).toEqual([]);
    },
  );
});

/**
 * Row 372 (MF2) — every writer that changes an ORDER's lines moves the order's revision, or is classified
 * why it need not. `expectedRevisionNumber` only protects an editor if EVERY lines-writer bumps it: a
 * merge that folds carts into the winner (or an invoice edit that back-syncs a line) changed what the
 * editor is looking at without the number moving, so a stale save silently reverted it.
 *
 * The writer set is REBUILT by predicate from the same AST scan as the units_v1 inventory above — every
 * method/function that creates, updates or deletes an `orderItem` (or an order's nested `lineItems`) — and
 * must equal this table both ways, so a new writer fails until it is classified.
 *   BUMPS        appends a revision in its own tx (a real call to the in-tx helper is proved)
 *   COVERED      only runs inside the named BUMPS writer's tx (the named writer must call it)
 *   NEW_ORDER    writes the lines of an order that does not exist yet: no earlier revision to go stale
 *   ORDER_GONE   deletes the order (or a merge loser) with its lines: nothing left to edit
 *   STATUS_ONLY  writes status / delivery / invoicing / derived-tax columns only (the inventory's FIELD_ONLY
 *                proof that it never writes qty, price or pack applies): the sale is unchanged
 */
type RevisionKind =
  "BUMPS" | "COVERED" | "NEW_ORDER" | "ORDER_GONE" | "STATUS_ONLY" | "NOT_AN_ORDER";
interface RevisionRow {
  kind: RevisionKind;
  why: string;
  /** COVERED only: the BUMPS writer whose tx this one runs in. */
  via?: string;
  /** COVERED only, when `via` does not call the writer itself: the save that runs both in one tx. */
  caller?: string;
  /** COVERED only: the step of `via` that calls this one, when `via` does not call it itself. */
  step?: string;
  /** STATUS_ONLY only, REQUIRED when the row writes line `status`: why it cannot revive a CANCELLED line. */
  lineStatus?: string;
  /** STATUS_ONLY only, REQUIRED when the row writes line `unitsPerBox`: why no count, price or amount moves with it. */
  clearsBox?: string;
}
const REVISION_CALLS = [
  "appendOrderRevisionInTx",
  "appendStoredRevisionInTx",
  "appendMergeRevisionInTx",
  "appendReopenRevisionInTx",
  "bumpRevisionIfSaleMoved",
];
/**
 * The columns a STATUS_ONLY writer may touch: delivery/invoicing state and derived stamps, never the sale. A line
 * `status` write can move a line between CANCELLED and live (a sale change), so it is NOT in this set: a row that
 * writes `status` must carry a `lineStatus` reason saying why it cannot revive a line under an open editor.
 */
const STATUS_COLUMNS = new Set([
  "lineDiscount", // W-3647: alone it moves no amount; whoever writes `subtotal` with it is not STATUS_ONLY
  "pricedAt", // W-3965: when the price was chosen; the sale itself is the same
  "deliveredQty",
  "invoicedQty",
  "backorderedPieces",
  "categoryTaxAmount",
  "categoryTaxType",
  "categoryTaxRate",
  "categoryPriceIncludesTax",
  "compositionMode",
  "recipeId",
  "recipeVersion",
  "position", // W-1187: the display order; a slot, never a sale column
  // W-3620: why a restricted line may be sold to this customer; the sale itself is the same
  "restrictionOverrideReason",
  "restrictionOverrideBy",
  "restrictionOverrideAt",
  "restrictionOverrideRuleIds",
]);
const U = "orders/orders.service.ts::OrdersService";
const UPDATE_ITEMS = `${U}.updateOrderItems`;
const CHANGE_REQUEST = `${U}.approveChangeRequestAtStop`;
const MERGE_ALL = "orders/order-merge-fold.ts::mergeAllPendingForCustomerImpl"; // SA-1162: moved out of the class
const FORCE = "orders/order-merge-fold.ts::forceConsolidateCustomerImpl";
const RECOMPUTE = "invoices/order-backsync.ts::recomputeOrderFromInvoices"; // R-1711 PR-1: moved out of the class
const covered = (via: string, why: string): RevisionRow => ({ kind: "COVERED", via, why });
const statusOnly = (why: string, lineStatus?: string): RevisionRow => ({
  kind: "STATUS_ONLY",
  why,
  lineStatus,
});
const REVISIONS: Record<string, RevisionRow> = {
  [UPDATE_ITEMS]: { kind: "BUMPS", why: "staff/buyer/driver edit: EDIT revision at the tx tail" },
  [CHANGE_REQUEST]: {
    kind: "BUMPS",
    why: "approved at-door change request: CHANGE_REQUEST revision in tx",
  },
  [MERGE_ALL]: {
    kind: "BUMPS",
    why: "folds loser carts into the winner: SYSTEM_MERGE revision in tx",
  },
  [FORCE]: { kind: "BUMPS", why: "same fold, forced: SYSTEM_MERGE revision in tx" },
  [RECOMPUTE]: {
    kind: "BUMPS",
    why: "invoice edit back-synced onto the order's lines: SYSTEM_INVOICE_SYNC revision in tx, only when a sale field was written",
  },
  "invoices/correction/sale-header-edit.ts::writeWording": {
    kind: "BUMPS",
    why: "W-3164: a charge's name only, never its count or price; EDIT revision in the same tx",
  },
  "invoices/order-backsync-lines.ts::repriceShortLine": covered(
    RECOMPUTE,
    "W-3234: its one caller; beside a line billed short the revision stays on purpose, so a page opened before still saves",
  ),
  "invoices/order-backsync-lines.ts::putBackRaise": covered(
    RECOMPUTE,
    "W-3234: its one caller; a line it wrote counts as touched, so the caller bumps",
  ),
  "invoices/finalize-order-recompute.ts::finalizeOrderRecompute": covered(
    RECOMPUTE,
    "cancels orphan lines; reports `touched` so the caller bumps",
  ),
  "invoices/line-discount-share.ts::saveTyped": {
    ...covered(
      RECOMPUTE,
      "W-3647: a discount typed on a draft invoice; the save's back-sync is told (`typed`) and bumps, but beside a part bill the revision stays, as above",
    ),
    caller: "invoices/invoices.service.ts::InvoicesService.update",
  },
  "orders/line-discounts.ts::refit": covered(
    UPDATE_ITEMS,
    "W-3647: line amounts settled in the edit's tx; approveChangeRequestAtStop calls it too and bumps the same way",
  ),
  "orders/order-line-removal.ts::writeLineRemoval": covered(
    UPDATE_ITEMS,
    "line struck off / removed by the edit",
  ),
  "orders/order-line-removal.ts::writeLineUpdate": covered(
    UPDATE_ITEMS,
    "line qty/price written by the edit",
  ),
  "invoices/correction/follow-invoice-lines.ts::followInvoiceLines": {
    kind: "COVERED",
    via: UPDATE_ITEMS,
    step: "orders/delivered-line-correction.ts::deliveredLineEdit",
    why: "W-3802: the order's lines take what their invoice stores, first in the edit's tx, whose own EDIT revision covers it",
  },
  "orders/unit-line-edit.ts::createUnitLine": covered(
    UPDATE_ITEMS,
    "unit-aware line created by the edit",
  ),
  "orders/settle-split-free-units.ts::settleSplitFreeUnits": covered(
    UPDATE_ITEMS,
    "re-derives free units + subtotal inside the edit/merge/approve tx",
  ),
  [`${U}.create`]: {
    kind: "NEW_ORDER",
    why: "the order does not exist yet: no earlier revision to go stale",
  },
  "order-templates/order-templates.service.ts::OrderTemplatesService.createOrderFromTemplate": {
    kind: "NEW_ORDER",
    why: "creates a new order; any merge into an existing one goes through mergeAllPendingForCustomer (BUMPS)",
  },
  "orders/merge-lock-recheck.ts::deleteLoserGuarded": {
    kind: "ORDER_GONE",
    why: "the merge loser's lines die with the loser order; the winner is bumped by the merge",
  },
  [`${U}.deleteOrder`]: { kind: "ORDER_GONE", why: "deletes the order and its lines" },
  "customers/customers.service.ts::CustomersService.deleteCustomer": {
    kind: "ORDER_GONE",
    why: "deletes the customer's orders with their lines",
  },
  "customers/customers.service.ts::CustomersService.deleteAllCustomers": {
    kind: "ORDER_GONE",
    why: "deletes every customer's orders with their lines",
  },
  "customers/customers.service.ts::CustomersService.runImportedCustomersCleanup": {
    kind: "ORDER_GONE",
    why: "deletes imported customers' orders with their lines",
  },
  "bookkeeping/bookkeeping.service.ts::BookkeepingService.createExpense": {
    kind: "NOT_AN_ORDER",
    why: "the nested `lineItems` are an expense's, not an order's",
  },
  [`${U}.reopenOrder`]: {
    kind: "BUMPS",
    why: "puts every item-CANCELLED line live again (a new sale of the whole order): SYSTEM_REOPEN revision in tx",
  },
  "orders/order-cancel-tx.ts::cancelOrderInTx": statusOnly(
    "order cancel: line status; deliveredQty / kept columns only on the void-sale path (cameBackLines / keptLines)",
    "moves lines TO cancelled with the order; a cancelled order takes no edit, and reopenOrder (BUMPS) is the only way back",
  ),
  "orders/order-cancel-tx.ts::clearChargeDelivered": statusOnly(
    "void sale: a charge line's deliveredQty only",
    "runs inside cancelOrderInTx on an order moving to cancelled; reopenOrder (BUMPS) is the only way back",
  ),
  "invoices/invoice-customer-move.ts::InvoiceCustomerMove.writeMove": statusOnly(
    "what was said about a restricted line for the old customer; every line stays as sold, so an open editor holds no stale sale",
  ),
  "orders/delivered-stamp.ts::stampDeliveredInFull": statusOnly(
    "delivery evidence (deliveredQty), not the sale",
  ),
  "orders/delivered-stamp.ts::markSaleDelivered": statusOnly(
    "delivery evidence (deliveredQty) of a voided sale coming back; the reopen in the same tx writes the revision",
  ),
  "orders/delivered-stamp.ts::stampAddedCharges": statusOnly(
    "delivery evidence on the added charge lines; updateOrderItems' own EDIT revision covers the new lines",
  ),
  "orders/note-alone.ts::saveNotesAlone": {
    kind: "BUMPS",
    why: "a line's notes, under the order row lock (lockEditedOrder): its own EDIT revision in tx",
  },
  "invoices/backsync-stock-settle.ts::settleBackSyncStock": statusOnly(
    "delivery evidence (deliveredQty) lowered with goods put back; its caller recomputeOrderFromInvoices holds the order row lock and moves the revision when the sale moved",
  ),
  "orders/typed-prices.ts::stampTypedPrices": {
    ...statusOnly(
      "W-3965: when the price was chosen (pricedAt); no amount moves, so an open page still saves",
    ),
    clearsBox:
      "W-4009: only to null, on a line with no unit name, boxes or pieces, whose price somebody typed; no count, price or amount moves",
  },
  "orders/held-short-counts.ts::carryBilledCounts": statusOnly(
    "the billed count (invoicedQty) of a re-created line; the edit's own EDIT revision covers the sale",
  ),
  "orders/delivered-stamp.ts::clearUnevidencedDelivered": statusOnly(
    "delivery evidence (deliveredQty), not the sale",
  ),
  "orders/office-evidence-completion.ts::completeOfficeEvidencedLines": statusOnly(
    "delivery evidence (deliveredQty), not the sale",
  ),
  "orders/delivered-line-correction.ts::applyLineCorrections": statusOnly(
    "delivery evidence (deliveredQty) lowered with a correction; the edit's own EDIT revision covers the sale",
  ),
  // B692: a manual PARTIALLY_DELIVERED records per-line delivery evidence (deliveredQty recompute), not the sale.
  "orders/order-pd-quantities.ts::writeOfficeDeliveries": statusOnly(
    "delivery evidence (deliveredQty), not the sale",
  ),
  "routes/routes.service.ts::RoutesService.completeStop": statusOnly(
    "delivery (deliveredQty), not the sale",
  ),
  "routes/routes.service.ts::RoutesService.completeWithPayment": statusOnly(
    "delivery (deliveredQty), not the sale",
  ),
  "routes/routes.service.ts::RoutesService.reopenStop": statusOnly(
    "delivery undo (deliveredQty/status), not the sale",
    "its where-clause is `status: { not: CANCELLED }`: it only moves live lines between delivery states",
  ),
  "orders/backorder-marker-writes.ts::writeValues": statusOnly(
    "backorder marker (backorderedPieces)",
  ),
  "orders/recompute-line-category-taxes.ts::recomputeLineCategoryTaxes":
    statusOnly("derived levy stamp"),
  "orders/line-composition.ts::syncLineCompositions": statusOnly(
    "derived recipe/composition stamp",
  ),
  "orders/order-edit-composition.ts::restoreCarriedComposition": statusOnly(
    "derived recipe/composition stamp",
  ),
  "orders/line-position.ts::densifyOrderLines": statusOnly(
    "W-1187: display position only (called inside the edit or merge that already moved the revision)",
  ),
  "orders/line-position.ts::restampKeptLines": statusOnly(
    "W-1187: display position only (called inside the replace that already moved the revision)",
  ),
  "orders/merge-unlisted-lines.ts::createUnlistedLoserLine": covered(
    MERGE_ALL,
    "an unlisted loser line appended to the winner; forceConsolidateCustomer calls it too and bumps the same way",
  ),
  "orders/order-line-order.ts::reorderOrderLines": statusOnly(
    "W-1187: presentation order only, no sale change: bumps Order.updatedAt (the CAS token) and writes an audit row, no revision",
  ),
  "invoices/finalize-order-recompute.ts::checkOrderCoverage": statusOnly("invoicedQty bookkeeping"),
  "invoices/partial-invoice-cas.ts::bumpInvoicedQtyCas": statusOnly("invoicedQty bookkeeping"),
  "invoices/invoices.service.ts::InvoicesService.adjustInvoicedQtyForInvoice":
    statusOnly("invoicedQty bookkeeping"),
  "invoices/invoices.service.ts::InvoicesService.rebuildSiblingDrafts":
    statusOnly("invoicedQty bookkeeping"),
  "invoices/invoices.service.ts::InvoicesService.reconcileOrderDraftInvoiceLocked":
    statusOnly("invoicedQty bookkeeping"),
  "invoices/split-draft-reconcile.ts::reconcileSplitOrderDrafts":
    statusOnly("invoicedQty bookkeeping"),
  "invoices/invoices.service.ts::InvoicesService.resyncOrderInvoicesForEdit":
    statusOnly("invoicedQty bookkeeping"),
  "invoices/invoiced-qty-derive.ts::setInvoicedQty": statusOnly(
    "B1659 C1: invoicedQty bookkeeping (the live invoices' billed quantity per order line); the back-sync that follows moves the revision",
  ),
};

/** The `data` keys of every DIRECT `orderItem` write in `node` ("..." for a spread or non-literal `data`). */
function orderItemWriteKeys(node: ts.Node, sf: ts.SourceFile): string[] {
  const keys: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const table = n.expression.expression;
      const op = n.expression.name.text;
      if (
        WRITE_OPS.has(op) &&
        !op.startsWith("delete") &&
        ts.isPropertyAccessExpression(table) &&
        table.name.text === "orderItem"
      ) {
        const arg = n.arguments[0];
        const data =
          arg && ts.isObjectLiteralExpression(arg)
            ? arg.properties.find(
                (p) => ts.isPropertyAssignment(p) && p.name.getText(sf) === "data",
              )
            : undefined;
        const lits = data && ts.isPropertyAssignment(data) ? objectLiterals(data.initializer) : [];
        if (lits.length === 0) keys.push("...");
        for (const lit of lits)
          for (const p of lit.properties)
            keys.push(
              ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)
                ? p.name.getText(sf)
                : "...",
            );
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...new Set(keys)];
}

/** Every named top-level unit of a file that can hold a line write: class methods, functions, arrow consts. */
function namedUnits(file: string, sf: ts.SourceFile): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  for (const [name, m] of classMethods(sf)) out.set(`${file}::${name}`, m);
  const visitClass = (n: ts.Node) => {
    if (ts.isClassDeclaration(n) && n.name) {
      for (const m of n.members) {
        if (
          ts.isPropertyDeclaration(m) &&
          m.initializer &&
          (ts.isArrowFunction(m.initializer) || ts.isFunctionExpression(m.initializer))
        )
          out.set(`${file}::${n.name.text}.${m.name.getText(sf)}`, m.initializer);
      }
    }
    ts.forEachChild(n, visitClass);
  };
  visitClass(sf);
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) out.set(`${file}::${st.name.text}`, st);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const init = d.initializer;
        if (
          ts.isIdentifier(d.name) &&
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        )
          out.set(`${file}::${d.name.text}`, init);
      }
    }
  }
  return out;
}

const isOrderLineWrite = (hits: string[]) =>
  hits.some((h) => h.startsWith("orderItem.") || h.startsWith("nested lineItems."));

/** The predicate: every named unit under apps/api/src that creates/updates/deletes an order's lines. */
function orderLineWriters(): string[] {
  const out: string[] = [];
  for (const [file, sf] of sourceFiles) {
    if (/(^|\/)testing\//.test(file)) continue; // spec fixtures, not product code
    for (const [key, node] of namedUnits(file, sf)) {
      if (isOrderLineWrite(lineWrites(node, sf))) out.push(key);
    }
  }
  return out;
}

describe("every order-lines writer moves the order revision or is classified (row 372 MF2)", () => {
  it("the predicate finds the known writers (a silent no-match cannot pass)", () => {
    const found = orderLineWriters();
    expect(found).toEqual(expect.arrayContaining([UPDATE_ITEMS, MERGE_ALL, FORCE, CHANGE_REQUEST]));
    expect(found).toContain("invoices/finalize-order-recompute.ts::finalizeOrderRecompute");
  });

  it("the predicate-built writer set equals the revision classification, both directions", () => {
    const scanned = orderLineWriters().sort();
    const classified = Object.keys(REVISIONS).sort();
    expect({ unclassified: scanned.filter((k) => !REVISIONS[k]) }).toEqual({ unclassified: [] });
    expect({ stale: classified.filter((k) => !scanned.includes(k)) }).toEqual({ stale: [] });
  });

  it("a BUMPS writer really calls the in-tx revision helper", () => {
    const missing = Object.entries(REVISIONS)
      .filter(([, r]) => r.kind === "BUMPS")
      .filter(([k]) => {
        const [file, name] = k.split("::");
        const node = namedUnits(file, sourceFiles.get(file)!).get(k);
        return !REVISION_CALLS.some((c) => references(node!, c, { callOnly: true }));
      })
      .map(([k]) => k);
    expect(missing).toEqual([]);
  });

  it("a COVERED writer names a BUMPS writer that actually reaches it", () => {
    const bad: string[] = [];
    for (const [k, r] of Object.entries(REVISIONS)) {
      if (r.kind !== "COVERED") continue;
      const via = r.via && REVISIONS[r.via];
      if (!via || via.kind !== "BUMPS") {
        bad.push(`${k}: via ${r.via} is not a BUMPS writer`);
        continue;
      }
      // `caller` runs both this one and `via`; else each one of the chain references the next
      const chain = [r.via!, ...(r.step ? [r.step] : []), k];
      const pairs = r.caller
        ? [k, r.via!].map((callee) => [r.caller!, callee])
        : chain.slice(1).map((next, i) => [chain[i], next]);
      for (const [from, callee] of pairs) {
        const file = from.split("::")[0];
        const node = namedUnits(file, sourceFiles.get(file)!).get(from)!;
        const name = callee.split("::")[1].split(".").pop()!;
        if (!references(node, name, { callOnly: false }))
          bad.push(`${k}: ${from} never references ${name}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("a STATUS_ONLY writer writes only status/delivery/invoicing/derived columns (never qty, price or pack)", () => {
    const bad: string[] = [];
    for (const [k, r] of Object.entries(REVISIONS)) {
      if (r.kind !== "STATUS_ONLY") continue;
      const [file] = k.split("::");
      const sf = sourceFiles.get(file)!;
      const keys = orderItemWriteKeys(namedUnits(file, sf).get(k)!, sf);
      // `status` can move a line between CANCELLED and live: only with a declared reason it cannot revive one
      const off = keys.filter(
        (c) =>
          !STATUS_COLUMNS.has(c) &&
          !(c === "status" && r.lineStatus) &&
          !(c === "unitsPerBox" && r.clearsBox),
      );
      if (keys.length === 0 || off.length > 0)
        bad.push(`${k}: ${keys.join(",") || "no literal data"}`);
    }
    expect(bad).toEqual([]);
  });

  it("no raw SQL writes an OrderItem outside the classified Prisma writers (the predicate cannot see it)", () => {
    const raw = /(UPDATE\s+"OrderItem"|DELETE\s+FROM\s+"OrderItem"|INSERT\s+INTO\s+"OrderItem")/i;
    const hits = [...sourceFiles.entries()]
      .filter(([file]) => !/(^|\/)testing\//.test(file))
      .filter(([, sf]) => raw.test(sf.text))
      .map(([file]) => file);
    // W-3345: only outPieces and packAtSale, one statement for all lines of a save; no sale field, so no revision.
    expect(hits).toEqual(["orders/line-stock-record.ts"]);
  });

  it("class-property arrow functions are enumerated too (a writer cannot hide in one)", () => {
    const sf = parse(
      "inline.ts",
      "class A { w = async (tx: any) => { await tx.orderItem.update({ data: { qty: 1 } }); }; }",
    );
    expect([...namedUnits("inline.ts", sf).keys()]).toContain("inline.ts::A.w");
  });
});

/**
 * R-1649 P3 (G-a, panel decision 2026-12-04): every writer of the order<->invoice LINK or COUNTER names the INV-1 row
 * that proves it (`invoices/testing/inv1-paths.ts`, driven by `invoices/order-invoice-invariant.db.spec.ts`), or
 * carries a reasoned `inv1Exempt`. AST only (L-205), the same scan home as the units_v1 inventory above.
 *
 * A writer is any named unit under apps/api/src (class method, function, arrow const, class-property arrow; `testing/`
 * excluded) that contains:
 *   - a write on an `orderItem`/`invoiceItem` delegate whose `data` (or an upsert's `create`/`update`) literally holds
 *     `invoicedQty` or `orderItemId`, which also covers an `orderItem.create` that carries `invoicedQty`;
 *   - a `delete`/`deleteMany` on either delegate;
 *   - a nested `items`/`lineItems` `create|update|...` carrying either key;
 *   - a call to a helper that writes or re-derives them (INV1_HELPERS), so a void, unvoid or delete caller cannot hide
 *     behind the helper.
 * LIMITS (same class as this file's others): a write whose `data` is a variable, a spread or a call result is invisible
 * (the copier's callers are caught by the `buildInvoiceItemData` helper entry instead); a nested delete is not tracked
 * (it cannot name a model); raw SQL is pinned by the revision block below. The scan reads every non-`testing/` file, so
 * the invoices/ writer files named by the decision are inside it; INV1_WRITER_FILES pins that they exist.
 */
const INV1_KEYS = new Set(["invoicedQty", "orderItemId"]);
const INV1_DATA_PROPS = new Set(["data", "create", "update"]);
const INV1_NESTED_OPS = new Set(["create", "createMany", "update", "updateMany", "upsert", "set"]);
const INV1_HELPERS = new Set([
  "buildInvoiceItemData", // the copier: the one place a link is born
  "rederiveInvoicedQty",
  "setInvoicedQty",
  "adjustInvoicedQtyForInvoice",
  "planInvoicedQtyAdjustment",
  "bumpInvoicedQtyCas",
  "relinkExactPairs",
  "relinkFromNonLiveLines",
  "stampBacksyncLink",
  "stampOrderItemLinks",
  "rebuildKeptItems",
]);
/** The invoices/ files the decision names: each must still exist (a rename fails here, not silently). */
const INV1_WRITER_FILES = [
  "invoices/invoice-line-relink.ts",
  "invoices/kept-invoice-lines.ts",
  "invoices/finalize-order-recompute.ts",
  "invoices/partial-invoice-cas.ts",
  "invoices/invoice-void-tx.ts",
  "invoices/unvoid-billing-claim.ts",
  "invoices/invoiced-qty-derive.ts",
];

type Inv1Entry =
  { inv1Row: (typeof INV1_ROWS)[number] } | { inv1Exempt: string; provedBy?: string[] };
const inv1 = (inv1Row: (typeof INV1_ROWS)[number]): Inv1Entry => ({ inv1Row });
const S = "invoices/invoices.service.ts::InvoicesService";
const BOTH_WIPED = {
  inv1Exempt:
    "both sides (order lines and invoice lines) are removed together: nothing is left out of step",
};
const CAS_SAFE = (provedBy: string) => ({
  inv1Exempt:
    "decision 'already safe at master': the counter is bumped by the CAS in the SAME transaction as the invoice is written",
  provedBy: [provedBy],
});
const INV1_WRITERS: Record<string, Inv1Entry> = {
  // W8 / W9 / W10 / W11: rebuild, sibling, resync and Update-from-order
  [`${S}.reconcileOrderDraftInvoiceLocked`]: inv1("W8 sole draft replace-all"),
  [`${S}.rebuildSiblingDrafts`]: inv1("W9 regulated sibling drafts"),
  "invoices/split-draft-reconcile.ts::reconcileSplitOrderDrafts": inv1(
    "W9 regulated sibling drafts",
  ),
  "invoices/kept-invoice-lines.ts::rebuildKeptItems": inv1("W9 regulated sibling drafts"),
  [`${S}.resyncOrderInvoicesForEdit`]: inv1("W10 resync after edit"),
  [`${S}.followDeps`]: inv1("W10 resync after edit"),
  "invoices/invoice-line-relink.ts::relinkExactPairs": inv1("W10 resync after edit"),
  "invoices/invoice-line-relink.ts::stampOrderItemLinks": inv1("W10 resync after edit"),
  "orders/edit-overpay-judge.ts::relinkFullList": inv1("staff edit"), // W-2667
  "invoices/partial-price-follow.ts::applyPartialPriceFollow": inv1("staff edit"), // W-2667: relinkFullList re-derives the counts after it
  "invoices/invoice-order-match.ts::assertEditReachesInvoices": inv1("staff edit"),
  "orders/held-short-counts.ts::carryBilledCounts": inv1("staff edit"), // W-2846: a full-list save that keeps its invoices
  "orders/edit-overpay-judge.ts::judgeOrKeepInvoices": inv1("staff edit"), // W-2846: relinks before the held look
  "invoices/update-from-order.ts::UpdateFromOrderService.write": inv1("W11 update from order"),
  [`${S}.fromOrderDeps`]: inv1("W11 update from order"),
  "invoices/invoice-line-relink.ts::relinkFromNonLiveLines": inv1("W11 update from order"),
  "invoices/invoiced-qty-derive.ts::setInvoicedQty": inv1("W11 update from order"),
  // W13: the back-sync of a hand edit onto the order
  "invoices/order-backsync.ts::recomputeOrderFromInvoices": inv1("W13 hand-added product line"),
  "invoices/finalize-order-recompute.ts::checkOrderCoverage": inv1("W13 hand-added product line"),
  "invoices/finalize-order-recompute.ts::finalizeOrderRecompute": inv1(
    "W13 hand-added product line",
  ),
  "invoices/invoice-line-relink.ts::stampBacksyncLink": inv1("W13 hand-added product line"),
  // W14-W17: void, delete, unvoid
  "invoices/invoice-void-tx.ts::voidInvoiceCoreInTx": inv1("W14 void"),
  "invoices/invoiced-qty-derive.ts::rederiveInvoicedQty": inv1("W14 void"),
  [`${S}.deleteInvoice`]: inv1("W15 delete"),
  [`${S}.adjustInvoicedQtyForInvoice`]: inv1("W17 unvoid"),
  [`${S}.unvoidInvoice`]: inv1("W17 unvoid"),
  // W22 / W25 and the replace-all edit
  "orders/order-line-removal.ts::writeLineRemoval": inv1("W22 strike-off"),
  "orders/orders.service.ts::OrdersService.updateOrderItems": inv1("staff edit"),
  "orders/merge-lock-recheck.ts::deleteLoserGuarded": inv1("W25 merge leaves a draft partial"),
  "orders/order-merge-fold.ts::forceConsolidateCustomerImpl": inv1(
    "W25 merge leaves a draft partial",
  ),
  // W1 / W2: CAS in the same transaction (decision: already safe)
  [`${S}.createSplitInvoices`]: CAS_SAFE("invoices/split-invoice-cas-2612.db.spec.ts"),
  [`${S}.createPartialFromOrder`]: CAS_SAFE("invoices/partial-invoice-cas-2070.db.spec.ts"),
  "invoices/partial-invoice-cas.ts::bumpInvoicedQtyCas": CAS_SAFE(
    "invoices/partial-invoice-cas-2070.db.spec.ts",
  ),
  // W12: the hand edit that drops lines. OPEN-2: its row lands with the P5 fix, not before.
  [`${S}.update`]: {
    inv1Exempt:
      "W12 OPEN-2: counter synced after commit by recomputeOrderFromInvoices; R-1649 P5 owns this writer's INV-1 row with its fix",
    provedBy: ["invoices/invoices.update-in-place.db.spec.ts"],
  },
  // W26 / W29: both sides wiped
  "orders/orders.service.ts::OrdersService.deleteOrder": BOTH_WIPED,
  "orders/order-delete-invoices.ts::teardownOrderInvoicesInTx": BOTH_WIPED,
  "customers/customers.service.ts::CustomersService.deleteCustomer": BOTH_WIPED,
  "customers/customers.service.ts::CustomersService.deleteAllCustomers": BOTH_WIPED,
  "customers/customers.service.ts::CustomersService.runImportedCustomersCleanup": BOTH_WIPED,
  "system-config/settings.controller.ts::SettingsController.clearFinancialData": BOTH_WIPED,
};

/** Hits (as labels) of one unit: empty = not an INV-1 writer. */
function inv1Writes(node: ts.Node, sf: ts.SourceFile): string[] {
  const hits = new Set<string>();
  const hasKey = (n: ts.Node): boolean => {
    let found = false;
    const v = (c: ts.Node) => {
      if (
        (ts.isPropertyAssignment(c) || ts.isShorthandPropertyAssignment(c)) &&
        INV1_KEYS.has(c.name.getText(sf))
      )
        found = true;
      ts.forEachChild(c, v);
    };
    v(n);
    return found;
  };
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const name = ts.isIdentifier(c)
        ? c.text
        : ts.isPropertyAccessExpression(c)
          ? c.name.text
          : "";
      if (INV1_HELPERS.has(name)) hits.add(`calls ${name}`);
      if (
        ts.isPropertyAccessExpression(c) &&
        WRITE_OPS.has(c.name.text) &&
        ts.isPropertyAccessExpression(c.expression) &&
        LINE_TABLES.has(c.expression.name.text)
      ) {
        const table = c.expression.name.text;
        if (c.name.text.startsWith("delete")) hits.add(`${table}.${c.name.text}`);
        const arg = n.arguments[0];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          const carries = arg.properties.some(
            (p) =>
              ts.isPropertyAssignment(p) && INV1_DATA_PROPS.has(p.name.getText(sf)) && hasKey(p),
          );
          if (carries) hits.add(`${table}.${c.name.text} sets a link or counter`);
        }
      }
    }
    if (ts.isPropertyAssignment(n) && NESTED_RELATIONS.has(n.name.getText(sf))) {
      for (const lit of objectLiterals(n.initializer))
        for (const p of lit.properties)
          if (p.name && INV1_NESTED_OPS.has(p.name.getText(sf)) && hasKey(p))
            hits.add(`nested ${n.name.getText(sf)}.${p.name.getText(sf)} sets a link or counter`);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...hits];
}

/** The INV-1 writer set of one parsed file, keyed like the inventory (`file::unit`). */
function inv1Scan(file: string, sf: ts.SourceFile): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, node] of namedUnits(file, sf)) {
    const hits = inv1Writes(node, sf);
    if (hits.length) out.set(key, hits);
  }
  return out;
}

/** The G-a verdict, shared by the real tree and the meta test: every failure as a readable line. */
function inv1Failures(
  found: string[],
  table: Record<string, Inv1Entry>,
  rows: readonly string[],
): string[] {
  const bad: string[] = [];
  for (const key of found) {
    const e = table[key];
    if (!e) bad.push(`${key} writes a link or counter and names no INV-1 row`);
    else if ("inv1Row" in e && !rows.includes(e.inv1Row))
      bad.push(`${key} names INV-1 row "${e.inv1Row}", which does not exist`);
    else if ("inv1Exempt" in e && !e.inv1Exempt.trim()) bad.push(`${key} is exempt with no reason`);
  }
  for (const key of Object.keys(table))
    if (!found.includes(key)) bad.push(`${key} is classified but writes no link or counter`);
  return bad;
}

describe("R-1649 P3 G-a: every link or counter writer names an INV-1 row", () => {
  const src = `
    class W {
      bad(tx) { return tx.orderItem.update({ where: { id: "a" }, data: { invoicedQty: 3 } }); }
      createsWithCounter(tx) { return tx.orderItem.create({ data: { qty: 1, invoicedQty: 1 } }); }
      linkOnly(tx) { return tx.invoiceItem.updateMany({ where: {}, data: { orderItemId: "x" } }); }
      deletes(tx) { return tx.invoiceItem.deleteMany({ where: { invoiceId: "i" } }); }
      nested(tx) { return tx.invoice.update({ where: {}, data: { items: { create: [{ orderItemId: "x" }] } } }); }
      viaHelper(tx) { return rederiveInvoicedQty(tx, "o", "i"); }
      readsOnly(tx) { return tx.orderItem.findMany({ where: { orderItemId: "x" }, select: { invoicedQty: true } }); }
      priceOnly(tx) { return tx.orderItem.update({ where: {}, data: { unitPrice: 1 } }); }
      onlyInWhere(tx) { return tx.invoiceItem.updateMany({ where: { orderItemId: "x" }, data: { qty: 1 } }); }
    }`;
  const sf = parse("inline.ts", src);
  const scanned = inv1Scan("inline.ts", sf);

  it("G-2 (meta): a synthetic writer that sets invoicedQty with no inv1Row fails the pin", () => {
    expect([...scanned.keys()].sort()).toEqual([
      "inline.ts::W.bad",
      "inline.ts::W.createsWithCounter",
      "inline.ts::W.deletes",
      "inline.ts::W.linkOnly",
      "inline.ts::W.nested",
      "inline.ts::W.viaHelper",
    ]);
    const found = [...scanned.keys()];
    // nothing named: every one of them fails
    expect(inv1Failures(found, {}, INV1_ROWS)).toHaveLength(found.length);
    // `bad` named with a real row passes for that writer; the rest still fail
    const withBad: Record<string, Inv1Entry> = {
      "inline.ts::W.bad": inv1("W8 sole draft replace-all"),
    };
    const failed = inv1Failures(found, withBad, INV1_ROWS);
    expect(failed).toHaveLength(found.length - 1);
    expect(failed.some((m) => m.startsWith("inline.ts::W.bad "))).toBe(false);
  });

  it("G-2 (meta): a row that does not exist, a blank exemption and a stale row each fail", () => {
    const found = ["inline.ts::W.bad"];
    const ghost = { "inline.ts::W.bad": { inv1Row: "W99 nothing" } } as unknown as Record<
      string,
      Inv1Entry
    >;
    expect(inv1Failures(found, ghost, INV1_ROWS)).toEqual([
      'inline.ts::W.bad names INV-1 row "W99 nothing", which does not exist',
    ]);
    expect(inv1Failures(found, { "inline.ts::W.bad": { inv1Exempt: "  " } }, INV1_ROWS)).toEqual([
      "inline.ts::W.bad is exempt with no reason",
    ]);
    expect(
      inv1Failures(
        found,
        { "inline.ts::W.bad": inv1("W14 void"), "inline.ts::W.gone": inv1("W14 void") },
        INV1_ROWS,
      ),
    ).toEqual(["inline.ts::W.gone is classified but writes no link or counter"]);
  });

  it("the invoices/ writer files the decision names still exist and are scanned", () => {
    for (const f of INV1_WRITER_FILES) expect([f, sourceFiles.has(f)]).toEqual([f, true]);
  });

  it("the real tree: the writer set equals the INV-1 table, every row exists, every exemption is reasoned", () => {
    const found: string[] = [];
    for (const [file, sf2] of sourceFiles) {
      if (/(^|\/)testing\//.test(file)) continue;
      for (const key of inv1Scan(file, sf2).keys()) found.push(key);
    }
    expect(found.length).toBeGreaterThan(25); // the scan really saw the writers
    expect(inv1Failures(found.sort(), INV1_WRITERS, INV1_ROWS)).toEqual([]);
  });

  it("an exemption that cites a spec cites one that exists", () => {
    const missing: string[] = [];
    for (const [key, e] of Object.entries(INV1_WRITERS))
      if ("provedBy" in e)
        for (const spec of e.provedBy ?? [])
          if (!fs.existsSync(path.join(SRC, spec))) missing.push(`${key} -> ${spec}`);
    expect(missing).toEqual([]);
  });
});
