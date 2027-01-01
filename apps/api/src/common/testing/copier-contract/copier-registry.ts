// The copier registry: for every place that COPIES a sales line into a new row, what happens to each
// column of the target model. Read copier-contract.spec.ts first (method, limits, how to fix a red).
// Source of the classifications: R-ui's copier audit (unitlabel-sweep §3b/§3c, cells re-checked
// against the code by the AST pass) — C-ids are that audit's ids. Columns are space-separated.
import type { Anchor } from "./copier-ast";

/** `B###` = a filed defect; `unfiled` = known absent, no id yet; `unverified` = not traced. */
export type GapRef = `B${number}` | "unfiled" | "unverified";
export type Model =
  | "InvoiceItem"
  | "OrderItem"
  | "EstimateItem"
  | "ReturnItem"
  | "CreditNoteItem"
  | "RecurringInvoiceItem";

export interface Copier {
  id: string;
  file: string; //     repo-relative to apps/api/src (server) or to the repo root (client, registry-only)
  fn: string;
  target: Model;
  anchor?: Anchor;
  /** "registry-only": listed (and its function/file must exist) but its columns are NOT checked. */
  coverage?: "registry-only";
  why?: string; //     required for registry-only
  carried?: string; //  copied from the source line (or the source line's own snapshot)
  reset?: string; //    deliberately set to a default (a wrong VALUE here is not detectable by key presence)
  rederived?: string; // recomputed from the live product / tier / promo / tax rules, or stamped by a helper after the literal (position)
  /** carried from the SOURCE line through create()'s internal `options.sourceLines` (invisible to the anchored literal): checked structurally, each key must appear in the copier's `sourceLines` literal */
  viaOptions?: string;
  /**
   * #2717 M3: what the copier does with the line's frozen component rows (OrderItemComponent /
   * InvoiceItemComponent), a relation the column check skips. carried = copied from the source line's
   * own rows; rederived = rebuilt from the recipe or rescaled from the line's own rows; na = the line
   * can never carry components. Required on every server-side OrderItem/InvoiceItem copier.
   */
  components?: "carried" | "rederived" | "na";
  na?: string; //       cannot apply (source has no such field, or the target fills it later by design)
  gaps?: Record<string, GapRef>; // should be carried but is not: the debt this contract pins
}

/** Columns that are identity, parent FK or bookkeeping, never a copy decision. */
export const INFRA: Record<Model, string> = {
  InvoiceItem: "id invoiceId createdAt updatedAt tenantId",
  OrderItem: "id orderId createdAt updatedAt tenantId",
  EstimateItem: "id estimateId createdAt updatedAt tenantId",
  RecurringInvoiceItem: "id recurringInvoiceId tenantId",
  ReturnItem: "id returnId tenantId",
  CreditNoteItem: "id tenantId creditNoteId createdAt",
};

/**
 * Units rebuild P0a: the sale-time unit-name snapshot columns exist (nullable) but no copier writes them
 * yet; the units PRs that start writing them move each from gaps to carried (the contract goes red the
 * moment a gap is written).
 */
const P0A_LABELS: Record<string, GapRef> = { baseLabel: "unfiled", packLabel: "unfiled" };
/**
 * SA-827: the invoice-unit snapshot columns are written ONLY by the issue snapshot (writeIssueDisplayUnits in
 * invoice-display-unit.ts, on the DRAFT -> issued transition), never by a copier. SA-1029: `baseLabel` is the same kind
 * (writeIssueBaseLabels), so it joins the reset on the InvoiceItem copiers. Any copy into a new DRAFT leaves them null (reset): the new invoice
 * snapshots its own display unit when it is first issued.
 */
const INVOICE_UNIT_RESET = "invoiceUnitLabel invoiceUnitFactor baseLabel";
/**
 * The InvoiceItem copiers' gaps: `baseLabel` is reset (SA-1029 A-1), `packLabel` and `lineCode` stay unfiled.
 * W-1187: `position` (the invoice line's slot) is REDERIVED on every copier below, never copied: a helper in
 * invoices/invoice-line-position.ts stamps it onto the built line objects AFTER the literal (`line.position = n`), so this
 * checker, which reads literal keys only, cannot see the write (and `carried` would go red). C1 `stampFromOrder` at
 * invoices.service.ts (the order's order); C2 `copyInvoicePositions` (the source's shown order); C5 `stampInvoicePositions`
 * (the payload's order; estimate convert too); C14 `stampInvoicePositions` (the file's row order); C6 goes through
 * InvoicesService.create, so it takes the template rows' read order. The guard that replaces this checker for position is
 * invoices/invoice-position-writers.inventory.spec.ts (every create site, and the helper calls beside it).
 */
const P0A_LABELS_LINECODE: Record<string, GapRef> = {
  packLabel: "unfiled",
  lineCode: "unfiled",
};

/**
 * Sitting 4 (SA-772 folder 1, SA-761 T-1): OrderItem.taxRate, the sale-time sales-tax rate snapshot. The column exists
 * (nullable, no backfill) but NO copier writes it until SA-761 T-2 / T-3 (the resolver stamp in create + template
 * generation, carried through merge and back-sync) merge after the apply, so it is a known gap on every OrderItem copier.
 */
const SA772_ORDER_TAX_GAP: Record<string, GapRef> = { taxRate: "unfiled" };

/**
 * W-3345: five empty columns on OrderItem for the stock design (decision record of 2026-12-28); nothing writes them yet.
 * `packAtSale` and `outPieces` get their writer in step 1, so they are a known gap on every OrderItem copier until then:
 * a new sale starts its own; at a merge the winner's `outPieces` is the sum; a line a bill adds (C17) gets its pack when
 * its goods leave. `packAtSale` at a merge isn't ruled yet. The other three never travel: a copy starts without them, and
 * a delivered line never merges.
 */
const W3345_STOCK_GAP: Record<string, GapRef> = { packAtSale: "unfiled", outPieces: "unfiled" };
const W3345_STOCK_RESET = " backPieces saidBackPieces keptPieces";

/**
 * W-3965: when a line's price was chosen (`pricedAt`; null = as old as the line). Nothing writes it yet, so it is a known gap
 * on every OrderItem and InvoiceItem copier until the API part: a copy then takes the source's time.
 */
const W3965_PRICED_AT_GAP: Record<string, GapRef> = { pricedAt: "unfiled" };

/**
 * W-3647: `lineDiscount`, a line's discount in full. A new sale starts without one (its first save after a discount fills
 * it); a merge carries it, or adds the two lines' together. On an invoice line it is that bill's part; an invoice without an
 * order has none.
 */
const W3647_NEW_SALE = " lineDiscount";

/**
 * Row 510: the staff restriction-override stamp on OrderItem / InvoiceItem (the four columns below). Lead + owner ruling
 * 2026-10-13 (#2093 stands): order->invoice (C1, which also builds the SPLIT-out lines: split is a copy that keeps the
 * stamp), invoice->order back-sync (C17) and merge (C9a/C9b: carry and warn) CARRY it; duplicate (C2), estimate convert
 * (C5), next-delivery approval (C8), recurring (C6) and template (C7) RESET it (a new sale is judged afresh; an old
 * override is never carried forward; a fresh override on C2/C5/C8 is a NEW stamp from that write's own judgement, never
 * a copy); historical import (C14) STAMPS a fixed "Imported (historical)" marker with the importing user and the rules
 * matched at import (no new column). Brief 1 landed every non-reset row as `gaps: "unfiled"` (true at its land: no copier
 * wrote the columns yet); brief 2 writes the four columns EXPLICITLY (never through a spread the contract cannot see) in C1
 * (`buildInvoiceItemData`), C17 (`recomputeOrderFromInvoices`'s create) and C9a/C9b (the merge's two create literals), so
 * those flipped to `carried`. C14 is `rederived`: its `itemsData` literal never holds the columns, and the import marker
 * (`import/import-restriction-marker.ts`) re-judges the imported catalog lines after the loop and writes all four in the
 * invoice's own run (`ruleId:STATE` keys at the state each rule matched, the importing user, "Imported (historical)").
 */
const R510_STAMP =
  "restrictionOverrideReason restrictionOverrideBy restrictionOverrideAt restrictionOverrideRuleIds";

const ORDER_FRESH = "deliveredQty invoicedQty overrideReason overriddenBy status";
const MERGE = {
  file: "orders/order-merge-fold.ts", // SA-1162: moved out of orders.service.ts
  target: "OrderItem" as const,
  anchor: { via: "delegate", model: "orderItem" } as Anchor,
  carried:
    "productId qty unitPrice subtotal lineDiscount priceType originalPrice promoFreeUnits boxes pieces unitsPerBox notes overrideReason overriddenBy status trackedCategoryId " +
    // B297: the loser line's trio, via `...copyCategoryTaxSnapshot(meta)` (SPREAD_HELPER_KEYS).
    "categoryTaxType categoryTaxRate categoryPriceIncludesTax " +
    // SA-716 MUST 2: the backorder marker is a fact of the sale; the fold CARRIES it (winner += losers').
    "backorderedPieces " +
    // SA ruling (#3418): the folded line's OWN author (its marker, else its loser order's rule), never the winner's.
    "authorChannel " +
    // W-1187 (D4): a created line takes the next slot after the winner's lines, in the losers' cart order.
    "position " +
    // row 510: the loser line's staff-override stamp (a fold keeps the acknowledged sale), via write.data.
    R510_STAMP,
  // #2717 M3: the stamp rides `...compositionStampOf(write.data)` (an opaque local spread, so not checked as
  // carried); the components are rescaled from the winner's own stored rows by syncOrderLineCompositions.
  rederived: "categoryTaxAmount compositionMode recipeId recipeVersion", // recomputeLineCategoryTaxes after the fold
  components: "rederived" as const,
  reset: W3345_STOCK_RESET.trim(),
  na: "deliveredQty invoicedQty name", // a catalog line shows its product's name; only an unlisted line has its own (C9c)
  gaps: {
    ...P0A_LABELS,
    ...SA772_ORDER_TAX_GAP,
    ...W3965_PRICED_AT_GAP,
    ...W3345_STOCK_GAP,
    // B776/SA-124a (#938): buildMergeLineWrites now carries the contributing line's OWN
    // snapshot pack through every write (the whole point of the fix — never re-split at the
    // live product's CURRENT pack) — unitsPerBox moved to carried above, gap closed.
    unitLabel: "unfiled",
    trackedSubcategoryId: "unverified",
  } as Record<string, GapRef>,
};

export const COPIERS: Copier[] = [
  {
    id: "C1",
    file: "invoices/invoices.service.ts",
    fn: "buildInvoiceItemData",
    target: "InvoiceItem",
    anchor: { via: "return" },
    carried:
      "productId qty unitPrice boxes pieces unitsPerBox unitLabel promoFreeUnits originalPrice priceType notes categoryTaxAmount orderItemId trackedCategoryId trackedSubcategoryId " +
      "categoryTaxType categoryTaxRate categoryPriceIncludesTax " + // B297: the order line's own trio, verbatim
      "overrideReason overriddenBy " + // H3b: the staff override reason + author, verbatim (staff-only reads)
      R510_STAMP, // row 510: order -> invoice carries the staff override (no re-warn), split included
    // #2717 M3: the FIXED stamp and the frozen component rows ride `...invoiceCompositionFields(...)`, an opaque
    // local spread (invoice-line-composition.ts), for exactly the pieces this bill covers.
    // W-1485: productCategoryLabel is the heading the line was created under, read from the order line's product at THIS build
    // (productCategoryLabelOf); the restatement rebuilds carry the stored label by orderItemId (invoice-line-grouping.ts).
    rederived:
      "description msrp taxRate subtotal discount lineDiscount compositionMode recipeId recipeVersion position productCategoryLabel", // position: stampFromOrder after the literal; subtotal, discount, lineDiscount: this bill's part of the order line's (W-3647)
    components: "carried",
    reset: INVOICE_UNIT_RESET,
    // #2169 (SA-395): built from a request line, never a copy of a system-stamped source line.
    na: "systemKind",
    gaps: { ...P0A_LABELS_LINECODE, ...W3965_PRICED_AT_GAP },
  },
  {
    id: "C2",
    file: "invoices/invoices.service.ts",
    fn: "duplicate",
    target: "InvoiceItem",
    anchor: { via: "prop", name: "items" },
    carried:
      "description productId qty unitPrice discount taxRate boxes pieces promoFreeUnits msrp subtotal trackedCategoryId trackedSubcategoryId categoryTaxAmount unitsPerBox originalPrice priceType notes " +
      // #2169 (SA-395): a duplicated NSF fee line stays a real system-written NSF line — carried
      // verbatim, same as every other snapshot column here.
      "categoryTaxType categoryTaxRate categoryPriceIncludesTax systemKind " + // B297: the source line's trio, verbatim
      "overrideReason overriddenBy " + // H3b: travel with the override price they explain
      "productCategoryLabel", // W-1485: a copy keeps the heading its source line was created under (the copy's lineGrouping is re-seeded)
    // unit lines are refused (409); order-linked invoices are refused (RF-011), and composed lines exist only on those
    na: "unitLabel orderItemId compositionMode recipeId recipeVersion" + W3647_NEW_SALE,
    // row 510: a duplicate is a new sale, re-judged; the source line's override is never copied.
    // SA-827: the display-unit snapshot is re-frozen at the copy's own first issue.
    reset: R510_STAMP + " " + INVOICE_UNIT_RESET,
    rederived: "position", // copyInvoicePositions after the literal: the source's shown order
    components: "na",
    gaps: { ...P0A_LABELS_LINECODE, ...W3965_PRICED_AT_GAP },
  },
  {
    id: "C4",
    file: "estimates/estimates.service.ts",
    // The one line builder for an estimate (create and the draft edit); `nested`: its outer return is not a line.
    fn: "priceEstimate",
    target: "EstimateItem",
    anchor: { via: "return", nested: true },
    carried:
      "description productId qty unitPrice subtotal priceType originalPrice boxes pieces unitsPerBox",
    gaps: {
      ...P0A_LABELS,
      unitLabel: "unfiled",
    },
  },
  // C5 (estimate -> invoice). Since B659 (#1279) convertToInvoice writes `items: { create: itemsData }`
  // from the SHARED builder, so the entry anchors on the builder and classifies it FROM THE ESTIMATE
  // PATH (estimateConvertLineItems feeds it). InvoicesService.create also uses this builder for request
  // lines; that caller is NOT_A_COPIER ("primary create from request lines").
  {
    id: "C5",
    file: "invoices/manual-invoice-lines.ts",
    fn: "buildManualInvoiceLines",
    target: "InvoiceItem",
    // `nested`: the builder's own `return { itemsData, subtotal }` must not count as a written line.
    anchor: { via: "return", nested: true },
    carried: "description productId qty unitPrice subtotal boxes pieces unitsPerBox",
    // B659: the category tax is priced at CONVERT time from the live category (never a quote-date
    // rate), and the B297 trio is stamped beside it (`...categorySnapshot`, an opaque spread).
    rederived:
      "taxRate msrp trackedCategoryId trackedSubcategoryId categoryTaxAmount categoryTaxType categoryTaxRate categoryPriceIncludesTax position productCategoryLabel", // position: stampInvoicePositions after the literal; productCategoryLabel: W-1485, the live product/category at convert time
    // row 510: the estimate line has no stamp; a convert is re-judged (a fresh override is a new stamp, not a copy).
    // SA-827: the display-unit snapshot is frozen at the new invoice's own first issue.
    reset: "discount " + R510_STAMP + " " + INVOICE_UNIT_RESET + W3647_NEW_SALE,
    // The estimate line has no such column / no order link; unit-aware lines are refused (409 UNIT_AWARE_LINE).
    // #2169 (SA-395): an estimate line, never a copy of a system-stamped source line.
    // H3b: EstimateItem has no overrideReason / overriddenBy columns.
    na: "promoFreeUnits notes orderItemId unitLabel systemKind compositionMode recipeId recipeVersion overrideReason overriddenBy",
    components: "na",
    gaps: {
      ...P0A_LABELS_LINECODE,
      ...W3965_PRICED_AT_GAP,
      priceType: "unfiled",
      originalPrice: "unfiled",
    },
  },
  {
    id: "C6",
    file: "recurring-invoices/recurring-invoices.service.ts",
    fn: "generateInvoiceFromTemplate",
    target: "InvoiceItem",
    anchor: { via: "prop", name: "items" },
    carried: "description productId qty unitPrice discount taxRate",
    // InvoicesService.create prices the category tax and stamps the B297 trio from the LIVE category.
    rederived:
      "subtotal msrp categoryTaxAmount categoryTaxType categoryTaxRate categoryPriceIncludesTax position productCategoryLabel", // position: stamped inside InvoicesService.create, in the template rows' read order; productCategoryLabel (W-1485): stamped there too, from the live product
    // #2169 (SA-395): a template-generated line, never a copy of a system-stamped source line.
    na: "originalPrice priceType promoFreeUnits notes orderItemId systemKind compositionMode recipeId recipeVersion overrideReason overriddenBy", // RecurringInvoiceItem has none of these columns
    // row 510 (#2093): a breached line is skipped, never stamped; an override is never carried forward.
    // SA-827: the display-unit snapshot is frozen at the generated invoice's own first issue.
    reset: R510_STAMP + " " + INVOICE_UNIT_RESET + W3647_NEW_SALE,
    components: "na",
    gaps: {
      ...P0A_LABELS_LINECODE,
      ...W3965_PRICED_AT_GAP,
      boxes: "B646",
      pieces: "B646",
      unitsPerBox: "B646",
      unitLabel: "unfiled",
      trackedCategoryId: "unverified",
      trackedSubcategoryId: "unverified",
    },
  },
  {
    id: "C7",
    file: "order-templates/order-templates.service.ts",
    fn: "createOrderFromTemplate",
    target: "OrderItem",
    anchor: { via: "prop", name: "lineItems" },
    carried: "productId qty notes position", // W-1187: the standing order's own line order (its template index)
    // B658: categoryTaxAmount is now priced from the live category (it was a hard 0), and B297 stamps
    // the trio beside it (`...categorySnapshot`, an opaque spread: presence is not checked).
    rederived:
      "unitPrice subtotal priceType originalPrice promoFreeUnits trackedCategoryId categoryTaxAmount categoryTaxType categoryTaxRate categoryPriceIncludesTax compositionMode recipeId recipeVersion " +
      // SA-714/SA-716: a standing order is a fresh sale — decrementStockForSale SETs the marker after the create.
      "backorderedPieces " +
      // SA ruling (#3418): the run's judged channel, stamped by `withAuthor` at the nested create.
      "authorChannel",
    components: "rederived", // #2717 M3: syncOrderLineCompositions plans a RECIPE line from the ACTIVE recipe, mode-gated
    na: ORDER_FRESH + W3647_NEW_SALE,
    reset: R510_STAMP + W3345_STOCK_RESET, // row 510 (#2093): template items have no stamp; a banned line is skipped, never stamped
    gaps: {
      ...P0A_LABELS,
      ...SA772_ORDER_TAX_GAP,
      ...W3965_PRICED_AT_GAP,
      ...W3345_STOCK_GAP,
      boxes: "B647", // W-3898 writes the three through `...split` for a line that counts pieces; a box line has none yet
      pieces: "B647",
      unitsPerBox: "B647",
      trackedSubcategoryId: "B658",
      unitLabel: "unfiled",
      name: "unfiled",
    },
  },
  {
    id: "C8",
    file: "orders/change-requests.service.ts",
    fn: "approveNextDelivery",
    target: "OrderItem",
    anchor: { via: "prop", name: "items" },
    carried: "productId qty boxes pieces",
    // The new line is written by OrdersService.create, which stamps the B297 trio from the live category.
    // D-20 / #1808 (SA-330): unitsPerBox, unitPrice, priceType and originalPrice are the SOURCE line's, passed as
    // create()'s INTERNAL `options.sourceLines` (orders/source-line.ts), never the live pack or today's price;
    // the contract checks each key is in approveNextDelivery's `sourceLines` literal. The subtotal is re-derived
    // by computeLineSubtotal at that carried pack and price; promoFreeUnits is 0 for a rollover line.
    viaOptions: "unitsPerBox unitPrice priceType originalPrice overrideReason overriddenBy",
    rederived:
      "name subtotal promoFreeUnits trackedCategoryId trackedSubcategoryId categoryTaxAmount position categoryTaxType categoryTaxRate categoryPriceIncludesTax compositionMode recipeId recipeVersion " +
      // SA-716: the rollover line is a fresh sale of the remainder — create()'s decrement SETs the marker.
      "backorderedPieces " +
      // SA ruling (#3418): create() stamps the creating principal's marker (the buyer pseudo-user: BUYER).
      "authorChannel",
    components: "rederived", // #2717 M3: written by OrdersService.create, which syncs compositions in its tx
    na: "deliveredQty invoicedQty status" + W3647_NEW_SALE, // overrideReason/overriddenBy ride viaOptions (D-20)
    reset: R510_STAMP + W3345_STOCK_RESET, // row 510: the rollover is a new sale through create(), re-judged; the source stamp is not passed
    gaps: {
      ...P0A_LABELS,
      ...SA772_ORDER_TAX_GAP,
      ...W3965_PRICED_AT_GAP,
      ...W3345_STOCK_GAP,
      unitLabel: "unfiled",
      notes: "unverified",
    },
  },
  {
    // IF-1S.R PR 3: the recurring run's sale. The template's lines become the DRAFT order's lines through createSale -> create():
    // a catalog line is `{ productId, qty[, boxes, pieces] }` and carries NO unitPrice (decideTierOverride would run first), its
    // agreed price and live pack ride `options.sourceLines` (orders/source-line.ts, one literal with every key, G5); a custom
    // charge is an unlisted line (`name`, `unitPrice`). The same split recurringLineSplit gives today's run.
    id: "C18",
    file: "recurring-invoices/recurring-sale.ts",
    fn: "saleDraft",
    target: "OrderItem",
    anchor: { via: "prop", name: "items" },
    carried: "productId qty name", // unitPrice: a catalog line's is the source line's (viaOptions); an unlisted line's own is the same figure
    viaOptions: "unitsPerBox unitPrice priceType originalPrice overrideReason overriddenBy",
    rederived:
      // boxes pieces: recurringLineSplit's split rides a spread (`...recurringLineSplit(...)`), which this checker cannot see
      "boxes pieces subtotal promoFreeUnits trackedCategoryId trackedSubcategoryId categoryTaxAmount categoryTaxType categoryTaxRate categoryPriceIncludesTax compositionMode recipeId recipeVersion position backorderedPieces authorChannel",
    components: "rederived", // written by OrdersService.create, which syncs compositions in its tx
    na: "deliveredQty invoicedQty status notes" + W3647_NEW_SALE,
    reset: R510_STAMP + W3345_STOCK_RESET, // a banned line never reaches here: the template is judged first, and the principal acknowledges nothing
    gaps: {
      ...P0A_LABELS,
      ...SA772_ORDER_TAX_GAP,
      ...W3965_PRICED_AT_GAP,
      ...W3345_STOCK_GAP,
      unitLabel: "unfiled",
    },
  },
  { id: "C9a", fn: "mergeAllPendingForCustomerImpl", ...MERGE },
  { id: "C9b", fn: "forceConsolidateCustomerImpl", ...MERGE },
  {
    // W-1187: the unlisted (catalog-free) loser line both merges append, one literal shared by C9a and C9b (it was
    // inline in each). Written from the loser line's own columns; never boxed, never a catalog line.
    id: "C9c",
    file: "orders/merge-unlisted-lines.ts",
    fn: "createUnlistedLoserLine",
    target: "OrderItem",
    anchor: { via: "delegate", model: "orderItem" },
    carried:
      "name qty unitPrice lineDiscount priceType originalPrice notes overrideReason overriddenBy authorChannel position",
    rederived: "subtotal categoryTaxAmount compositionMode recipeId recipeVersion", // computeLineSubtotal; the tax pass after the merge
    reset: "productId status", // an unlisted line has no product; it lands PENDING on the winner
    components: "na", // an unlisted line is never composed
    na: "deliveredQty invoicedQty promoFreeUnits boxes pieces unitsPerBox trackedCategoryId categoryTaxType categoryTaxRate categoryPriceIncludesTax backorderedPieces packAtSale outPieces backPieces saidBackPieces keptPieces", // no product, no stock
    gaps: {
      ...P0A_LABELS,
      ...SA772_ORDER_TAX_GAP,
      ...W3965_PRICED_AT_GAP,
      unitLabel: "unfiled",
      trackedSubcategoryId: "unverified",
      // the loser line's staff-override stamp is not carried onto an unlisted line (the catalog literal carries it)
      restrictionOverrideReason: "unverified",
      restrictionOverrideBy: "unverified",
      restrictionOverrideAt: "unverified",
      restrictionOverrideRuleIds: "unverified",
    },
  },
  {
    id: "C10",
    file: "credit-notes/credit-notes.service.ts",
    // #2648: create()'s row + items insert moved into insertCreditNoteInTx (shared with the reissue).
    fn: "insertCreditNoteInTx",
    target: "CreditNoteItem",
    coverage: "registry-only",
    why: "the rows are `{ ...i, creditNoteId, tenantId }` spread from validateAndBuildCnItems output: no local literal to read",
  },
  {
    id: "C11",
    file: "returns/returns.service.ts",
    fn: "create",
    target: "ReturnItem",
    anchor: { via: "prop", name: "items" },
    carried: "productId qty reason restock condition notes sourceOrderItemId", // SA-1042 B9b: a line item records its line
    // priced later by priceReturn; B1458: neverBilledQty is frozen later, at receive (never at create); W-3345: alreadyBack is set later too
    na: "unitPrice subtotal taxAmount categoryTax priceSource originalPrice overrideReason overriddenBy neverBilledQty alreadyBack",
    gaps: {
      ...P0A_LABELS,
      boxes: "B665",
      pieces: "B665",
      unitsPerBox: "B665",
      sourceOrderId: "unfiled",
      sourceInvoiceItemId: "unfiled",
    },
  },
  {
    id: "C12",
    file: "returns/inline-returns.service.ts",
    fn: "captureInTx",
    target: "ReturnItem",
    anchor: { via: "prop", name: "items" },
    carried:
      "productId reason restock condition sourceOrderId sourceInvoiceItemId sourceOrderItemId unitPrice subtotal taxAmount categoryTax priceSource originalPrice overrideReason overriddenBy",
    rederived: "qty", // TRUE pieces, unlike C11 (B660)
    // B1458 / SA-1544 L-3: an INLINE row never carries a never-billed split (null); W-3345: alreadyBack is never set at create
    na: "neverBilledQty alreadyBack",
    gaps: {
      ...P0A_LABELS,
      boxes: "B660",
      pieces: "B660",
      unitsPerBox: "B660",
      notes: "unverified",
    },
  },
  {
    id: "C14",
    file: "import/import.service.ts",
    fn: "importInvoices",
    target: "InvoiceItem",
    anchor: { via: "push", name: "itemsData" },
    carried: "description productId qty unitPrice subtotal discount",
    reset: "taxRate " + INVOICE_UNIT_RESET + W3647_NEW_SALE, // taxRate forced 0
    rederived: R510_STAMP + " position", // position: stampInvoicePositions in the file's row order; row 510: the import marker (see R510_STAMP), written after the loop, not in this literal
    // #2169 (SA-395): an imported CSV line, never a copy of a system-stamped source line.
    na: "productCategoryLabel originalPrice msrp priceType boxes pieces unitsPerBox promoFreeUnits notes orderItemId trackedCategoryId trackedSubcategoryId categoryTaxAmount unitLabel categoryTaxType categoryTaxRate categoryPriceIncludesTax systemKind compositionMode recipeId recipeVersion overrideReason overriddenBy",
    components: "na",
    // row 510 (#2093): historical import is exempt; it STAMPS the fixed "Imported (historical)" marker (importing user,
    // rules matched at import) AFTER the loop, through import-restriction-marker.ts: re-derived from the live rules.
    gaps: { ...P0A_LABELS_LINECODE, ...W3965_PRICED_AT_GAP },
  }, // CSV: per-piece by construction
  // C17 (not in R-ui's first table: the discovery pass found it; R-ui then verified it, invoices.service.ts
  // 2273-2420, callers 3540/3601/6342 = invoice edit and status flows). It UPDATES an existing order line, and
  // CREATES a new OrderItem when an invoice line has a productId and matches no order line. Only the CREATE
  // branch is checked here (delegate orderItem.create). CREATE loses name, priceType (falls to the column
  // default STANDARD even for a promo line), originalPrice, notes, unitLabel and position. Row 373: the category,
  // subcategory and rate trio are carried from the invoice line (the order -> invoice copier no longer falls
  // back to the live product, so an uncategorised new order line would stay uncategorised).
  // UNVERIFIED: UPDATE forces status PENDING and invoicedQty = qty on EVERY recompute; whether that flips a
  // DELIVERED or CANCELLED line is untraced (status and invoicedQty sit under `reset` until it is).
  {
    id: "C17",
    file: "invoices/order-backsync.ts", // R-1711 PR-1: moved out of invoices.service.ts
    fn: "recomputeOrderFromInvoices",
    target: "OrderItem",
    anchor: { via: "delegate", model: "orderItem" },
    carried:
      "productId qty unitPrice subtotal lineDiscount boxes pieces unitsPerBox unitLabel categoryTaxAmount promoFreeUnits " +
      "trackedCategoryId trackedSubcategoryId categoryTaxType categoryTaxRate categoryPriceIncludesTax " + // row 373
      "position " + // W-1187: a line the invoice edit adds goes last (linePositionAllocator)
      R510_STAMP, // row 510: a line rebuilt from an invoice line keeps its staff-override stamp
    // SA-716: a line rebuilt from invoice lines has no sale-time stock history — backorderedPieces stays 0.
    reset: "priceType status invoicedQty backorderedPieces" + W3345_STOCK_RESET,
    // SA ruling (#3418): an invoice edit is a staff-initiated path, so the back-synced new line is STAFF.
    rederived: "name compositionMode recipeId recipeVersion authorChannel",
    components: "rederived", // #2717 M3: syncOrderLineCompositions runs right after the back-sync loop
    na: "deliveredQty overrideReason overriddenBy",
    gaps: {
      ...P0A_LABELS,
      ...SA772_ORDER_TAX_GAP,
      ...W3965_PRICED_AT_GAP,
      ...W3345_STOCK_GAP,
      originalPrice: "unfiled",
      notes: "unfiled",
    },
  },
  // Client copiers: NOT column-checked (the spec is API-side; a request body is not a Prisma model).
  // C3 (web Duplicate rebuild) was retired by B644 (#1159): the button now calls the server endpoint. The client set is C15, C16.
  {
    id: "C15",
    file: "apps/mobile/lib/order-tracking-logic.ts",
    fn: "buildReorderItems",
    target: "OrderItem",
    coverage: "registry-only",
    why: "mobile reorder request body",
  },
  {
    id: "C16a",
    file: "apps/web/app/(dashboard)/invoices/[id]/edit/page.tsx",
    fn: "",
    target: "InvoiceItem",
    coverage: "registry-only",
    why: "web invoice edit PATCH replace-all",
  },
  {
    id: "C16b",
    file: "apps/mobile/lib/invoice-totals.ts",
    fn: "invoiceLineDto",
    target: "InvoiceItem",
    coverage: "registry-only",
    why: "mobile invoice edit PATCH line DTO (B656)",
  },
];

/** Functions that write the target models but do not COPY a line; each needs its reason. */
export const NOT_A_COPIER: Record<string, string> = {
  "invoices/invoices.service.ts::create": "primary create from request lines",
  "invoices/invoices.service.ts::update":
    "replace-all from the edit request (the client side is C16)",
  "invoices/invoices.service.ts::runCreation": "consumes C1's output",
  "estimates/estimates.service.ts::create": "writes C4's lines (priceEstimate) from the request",
  "estimates/estimates.service.ts::update":
    "draft edit replace-all from the request, through C4's builder (priceEstimate)",
  "estimates/estimates.service.ts::convertToInvoice":
    "consumes C5's builder (buildManualInvoiceLines)",
  "invoices/invoices.service.ts::reconcileOrderDraftInvoiceLocked": "consumes C1's output",
  "invoices/invoices.service.ts::rebuildSiblingDrafts": "consumes C1's output",
  "legacy-import/post/opening-poster.ts::postCustomerChunk":
    "IF-3c PR 24a: builds one synthetic 'Balance brought forward' line per staged item; it copies no source line",
  "invoices/update-from-order.ts::write":
    "consumes C1's output (deps.build is buildInvoiceItemData); a kept row is never re-copied",
  // hygiene C1b: moved to invoice-payments.ts (InvoicesService.setCheckStatus is now a delegate that writes nothing)
  "invoices/invoice-payments.ts::setCheckStatus": "synthesises the NSF fee line, not a copy",
  // W-1903: the fee's own invoice, written in the bounce transaction when the bounced invoice was written off.
  // W-3361: billNsfFeeInvoiceInTx and returns/cash-left.ts both write through it
  "invoices/nsf-fee-invoice.ts::writeFeeInvoiceInTx":
    "synthesises the NSF fee line, or one line per pay-out of an undone return; not a copy",
  "order-templates/order-templates.service.ts::create": "template lines from the request",
  "order-templates/order-templates.service.ts::update": "template lines from the request",
  "orders/orders.service.ts::create": "primary create from request lines",
  "orders/orders.service.ts::updateOrderItems": "order edit from the request",
  "orders/unit-line-edit.ts::createUnitLine":
    "units_v1 line create inside updateOrderItems' order edit, from the request (not a copy)",
  "orders/orders.service.ts::approveChangeRequestAtStop":
    "at-door line from the change-request payload",
  "recurring-invoices/recurring-invoices.service.ts::create": "template lines from the request",
  "recurring-invoices/recurring-invoices.service.ts::update": "template lines from the request",
};

/** Whole files that write items of OTHER models (the discovery pass matches relation names, not types). */
export const NOT_SALES_FILES: Record<string, string> = {
  "bookkeeping/bookkeeping.service.ts": "expense line items",
  "inventory/inventory.service.ts": "purchase-order items",
  "vendor-bills/vendor-bills.service.ts": "vendor-bill items",
};
