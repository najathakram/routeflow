/**
 * Size ratchet — 23 of the largest source files may not grow past baseline + a small headroom.
 * P10: every apps/web source file of 2,500+ lines must be one of them (the giant-finder test below).
 *
 * Source: local-assets/handoff/2026-09-19/repo-hygiene-audit.md §3 (the busiest AND biggest files —
 * orders/invoices services and their specs are touched 27-38 times a month, so every PR near them
 * risks a conflict). A feature that has to touch one of these first extracts its slice into its own
 * file (the LineItemRow prefactor pattern), so the giant ends up SMALLER, never larger.
 *
 * When you shrink one, lower its baseline here in the same PR — the ratchet only ever moves down.
 * A file listed here that no longer exists fails too (a rename must re-point its row, never
 * silently drop out of the ratchet).
 *
 * Runs in the `test:repo-truth` lane (jest.repo-truth.config.js) — it reads files in apps/web and
 * apps/mobile, so it must run on every scoped pre-push, not only when apps/api changes.
 */

import * as fs from "fs";
import * as path from "path";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

/**
 * Headroom above each baseline: a lane that adds a few lines to a giant while doing real work
 * must not go red on +1. Growth BEYOND it means the slice you are adding belongs in its own
 * module. The ratchet only ever moves DOWN — when you shrink a file, lower its baseline here in
 * the same PR (never raise one).
 */
const HEADROOM = 25;

/** Repo-relative path → baseline line count (measured 2026-09-19 at 91d323de). */
const BASELINE: Record<string, number> = {
  // SA-124f/SA-124h: the 5710 -> 5755 raise made after B776's SA-124e round was WRONG — no
  // approval for a raise exists (ratchets only ever move down; a raise is the owner's call, not
  // a lane's or the SA's), and the PR body's "the SA/fleet lead accepted this baseline move" note
  // was never true. R1 (SA-124g/h's fallback scope) reverted updateOrderItems' replaceAll rebuild
  // to master byte-for-byte, so the growth that prompted the raise is gone; restored to 5710.
  // Round 4 continued: merging origin/master brought in its own unrelated growth (operator
  // tier-price select columns, +6) — SA-124h's instruction was to extract until the MERGED file
  // is comfortably under the old ceiling, not merely within headroom. buildReplaceAllLineData
  // (the replaceAll rebuild's per-item price/data build) moved verbatim to its own file
  // (orders/replace-all-line-build.ts) — 5740 -> 5540. Lowered to the measured value. Round 5
  // (sourceLineId): buildExistingLineMaps also extracted — still fits at 5540, unchanged.
  "apps/api/src/orders/orders.service.ts": 4512, // W-1503 K0: the order-delete invoice teardown -> order-delete-invoices.ts (was 4540 measured on master 5ce111b64f; baseline 4517); SA-1506 PR-1 prefactor: per-line qty/split resolution -> edited-line-qty.ts, plus the imports only it used (was 4566 measured on master e54804c47a; baseline 4542); SA-1162: mergeAllPendingForCustomer + forceConsolidateCustomer bodies -> order-merge-fold.ts, plus the imports only they used (was 5051 measured on master f932dabcc8; baseline 5033); SA-1160: findOne body -> order-find-one.ts, plus the imports only it used (was 5187 measured on master e30d385326 + #4321; baseline 5152); SA-1124 PR-1a (offline create) merged onto master c05d8e25f5: measured 5152 (was 5181; PR-1a prefactors moved create()'s own-customer and DRIVER link branches out); W-1187 prefactor (SA-065 class): the merges' unlisted loser-line create -> merge-unlisted-lines.ts createUnlistedLoserLine (was 5217 measured on 27d8125e17; baseline 5192); prefactor (SA-065 class): sweepAllPendingOrders body -> order-sweep.ts (was 5294 measured on be47146b3; baseline 5273); SA-861 commit 1: changeStatus customer-notification block -> order-status-notify.ts (was 5325; measured 5273); B297 PR3: recomputeLineCategoryTaxes body -> recompute-line-category-taxes.ts (was 5345); #2716c/SA-592a: BOGO counterpart snapshot -> replace-all-line-build.ts (was 5359); #2716c/SA-592: tier-restore adapter (measured 5359); #2716c: (B)/(C) local classifiers -> staff-line-price.ts (was 5408; measured 5361 on #2751); #2563: diff removals -> order-line-removal.ts (was 5419); #2530: replay-key lookup + stamping -> merge-idempotency.ts (was 5487; measured 5501 on master d7d1cb88); #2391/SA-065: changeStatus transition table -> order-status-transitions.ts (was 5488); #2094: findOrderIdByIdempotencyKey -> merge-idempotency.ts to fit the inline-return hooks (was 5540); B776/SA-124a: buildMergeLineWrites replaced both merge methods' own live-pack fold (was 5751; SA-065 before that: appendOrderRevision -> order-revisions.ts, was 5780; U1 before that: class tail -> order-lifecycle.ts, 5880)
  "apps/api/src/invoices/invoices.service.ts": 4190, // W-1898 repair: findOne -> invoice-find-one.ts (master 096ceca74a measured 4300; baseline = measured 4190); IF-1S.R PR 3: createInvoiceFromOrder's due date, T&C, label and notes -> order-invoice-text.ts (was 4308 on the PR branch; measured 4281), then its WithTenant twin's due date + label -> orderInvoiceDue (baseline = measured 4270); R-1711 PR-1: the recomputeOrderFromInvoices body -> order-backsync.ts, thin delegate kept, plus the imports only it used (was 4443 measured on master be21d0df1a; baseline = measured 4284); Hygiene C1b (B733): the payment write bodies (writeInvoicePayment, updatePayment, deletePayment, setCheckStatus) -> invoice-payments.ts, delegates kept; recordDeliveryPaymentInTx's body went to delivery-payment-writer.ts with W-1503 A4 (master fad943fadd measures 4853 on its 4862 row -> measured 4419 after merging it with B1618 #4939 ported into invoice-payments.ts; was 4407 on master 7f89241f5c, 4435 on 522141a5cd); W-1503 A4 merged onto master a2566e6bab: recordDeliveryPaymentInTx body -> delivery-payment-writer.ts on top of W-1504 PR-2's void-core move (5033 on master; baseline = measured 4862 with both removals); W-1504 PR-2 commit 1: void core -> invoice-void-tx.ts (was 5101 measured on master dc0a219b85 with W-1473 C3; baseline = measured 5033 after the master merge); W-1503 H-3: deletePayment voids through voidPaymentInTx (was 5153 after H-2; baseline = measured 5095 after the master merge); IF-1S PR 3: prefactor groupOrderLinesForInvoicing body -> invoice-line-groups.ts (was 5199 measured on master 9cb534a19e; 5149 after it), then the translator seam (+9: the sale revision through the restatement); baseline = measured 5158; C-2 commit 1: resolveDefaultTerms body -> default-terms.ts (was 5239 measured on master 62ee771a50; baseline = measured 5180); W-1471 A0: writeStandalonePayment -> standalone-payment-writer.ts (was 5396 measured on master 881fcd25ea; baseline = measured 5214); SA-1508 commit 3R: unvoidInvoice body back in the service (its four pins read it there); commit 3: revertInvoiceToDraft + reopenInvoice bodies -> invoice-draft-return.ts (was 5465 measured after commit 2; measured 5385 after commit 3, 5422 after 3R; baseline = measured, headroom 25); SA-1508 commit 1: updateTerms body -> invoice-terms-edit.ts (was 5542 measured on master bc6fb682d0; measured 5459 after; baseline = measured 5459, not 5434 as an earlier draft of this note said); SA-1124 PR-1b (review gate) merged onto master d4abf05d02: measured 5517 (was 5583; PR-1b moved findAll's list page to invoice-list.ts); SA-1050 PR-1: writeOff + its pre-read refusal -> invoice-write-off.ts (was 5601; measured 5583 on master 06e41dca24 + this change); SA-065 (row 460): revertLinkedInvoicesForOrderEdit body + its doc -> order-edit-revert-set.ts (was 5634; measured 5601 on master 2a8f10dd79 + #3772 merged, 5662 before the extraction; the display-unit clear stays in the owning service, G1); sendReminder + the shared recipient rule -> invoice-reminder-email.ts (was 5695; measured 5634 on master ebc237be0 + this change); SA-065: all-payments list + CSV export + findPaymentById -> payment-list-query.ts (was 5857; measured 5695 on the row-510 branch); review MUST-3: sendEmail + sendReminder payloads -> invoice-email-payload.ts (measured 5857); row 588 prep: duplicate() line copy -> duplicate-line-data.ts (was 5897; measured 5863); SA-814e: regular-tax allocator -> manual-invoice-context.ts (was 5916; measured 5888); #1529: computeDepositFields -> deposit-fields.ts (was 5926; measured 5916 on 1f9f48f0 + this change); #2557: KPI tiles -> invoice-kpi-summary.ts (was 6075; measured 6081 on master 538d81c6); payment receipt images -> payment-image.ts (was 6111; measured 6127 on master 1a55c021); #2178: revert-set selection -> order-edit-revert-set.ts (was 6124; measured 6111 after the bdc2e019 merge); Train A (owner, 3 merge trains): #2323 (SA-065 resync extraction, 6163) then #2117 (F-05 PR2 invoice-list-query extraction, 6151) compose to a measured 6124; lower-of, never raised.
  "apps/api/src/orders/orders.service.spec.ts": 9439, // #2563: OrdersController merge-choice block -> orders.controller.merge-choice.spec.ts (was 9511);
  "apps/api/src/import/import.service.ts": 3304, // W-3471: two unused repair functions removed (was 3361; measured 3304); B1567 PR-3: products-import row matching -> import/products-import-match.ts (measured 3361); B1562 PR-1 commit 1 (import-stock decision 2026-12-02): importInventory body -> import/inventory-import.ts, plus the imports only it used (was 3558 measured on master f83adaef97; baseline = measured 3370, a new tracked row, not a raised cap)
  "apps/api/src/customers/customers.service.ts": 3276, // #2558/SA-510a: delete pre-flight + in-tx guards -> customer-delete-preflight.ts (was 3307; 3332 at the cap)
  "apps/api/src/invoices/invoices.service.spec.ts": 9351,
  "apps/web/app/(dashboard)/customers/[id]/page.tsx": 3953, // W-3827: the heading -> [id]/_components/CustomerHeading.tsx (was 3963); P10: lowered to measured (was 4378)
  "apps/web/app/(dashboard)/orders/[id]/page.tsx": 2201, // #2215: the line editor -> orders/[id]/_components/order-line-edit.tsx (was 3705); M4a-1: scan-level line helpers -> orders/[id]/scan-level-line.tsx (was 3720)
  "apps/api/src/customers/customers.service.spec.ts": 3138, // #2587: REG-B189 destruction pins retired (was 3209)
  "apps/api/src/routes/routes.service.ts": 3071, // SA-1101: stop-close outcome step -> routes/stop-outcome.ts (was 3103); #3542 prefactor (SA-065, SA-967): the RF-019 idempotency helpers -> routes/route-idempotency.ts (was 3119; measured 3143 on master ebc237be0, 3103 after); #2514: run-status checks -> delivery-lines.util.ts (was 3126); #2562 (#2135): run-stop reorder body -> run-stop-reorder.ts; merged file measures 3126 (wc -l, SA-425a/512c). // #2512: POD-ingest helpers -> routes/pod-ingest.ts (was 3189); prefactor: run/stop select shapes + status constants live in routes/routes.constants.ts (was 3270)
  "apps/web/app/(dashboard)/products/[id]/page.tsx": 2869,
  "apps/mobile/app/(operator)/(tabs)/orders/[id]/edit-items.tsx": 1405, // #2340 prefactor (re-derived after #2444 moved StepperRow to components/EditItemsStepperRow): DraftItemCard, PriceOverrideModal, the unlisted card+modal, CreateCreditNoteModal, ProductPicker and the StyleSheet moved verbatim to components/edit-items/*; marginFloorPrice -> lib/margin-floor-price.ts (master was 3205 after #2444). Measured, not rounded.
  "apps/mobile/components/NewOrderScreen.tsx": 2560, // #2339: styles, CartModal (+ its sections, UnlistedCartRow), LinePriceModal, UnlistedItemModal, CreateCreditNoteSheet, CustomerPickerView and the shared types -> components/new-order/ (was 4056; measured 2560 on 8fa135c2 + this change); SA-085: lineUnitFor + the total/totalItems memo -> lib/cart-order-total.ts (executable pin for the order-total fix) (was 4078)
  "apps/web/app/(dashboard)/inventory/page.tsx": 1765, // OB-5: StockTable + its StockItem/VariantInfo types -> inventory/_components/StockTable.tsx (was 2152; measured 2155 on master bdeeb63970); P10: lowered to measured (was 3303; master 2a0af0f319)
  "apps/web/components/ScanInvoiceModal.tsx": 3134,
  // P10: every apps/web source file of 2,500+ lines, measured on master 2a0af0f319 (wc -l).
  "apps/web/app/(dashboard)/orders/_components/CreateOrderModal.tsx": 3542, // W-2475: the paste list wiring (1 import, 13 lines) after the prefactor moved the scan undo and the draft fields out (was 3543; measured 3542); W-1870 PR-2: the one start rule moved to @routeflow/pricing (was 3549; measured 3543)
  "apps/web/app/(dashboard)/invoices/new/page.tsx": 2835, // W-2585: the sale submit -> new/_components/use-sale-submit.ts (was 2933); W-1870 PR-10 (SA-065): ExistingOrderInvoiceFlow -> new/_components/ExistingOrderInvoiceFlow.tsx plus the imports only it used (was 3071 on the PR-9 head; measured 2946), then LineUnitControl -> new/_components/LineUnitControl.tsx (measured 2933 at the final head, dead imports dropped; baseline = the true measured count, never padded); W-1870 PR-3 commit 3: the start, the stock note, the cost eye, the tier verdict and the created-product reset (3024 after commit 1; measured 3047). Commit 1: the price-history mount and the margin hint -> invoices/_components/InvoiceLineAids.tsx, after PR-0 moved the pickers out (was 3314; measured 3024). I-214: baseline = head-measured count (commit 1 moved LevelCount out, 3302; the history cell adds 12)  // I-214 commit 1: LevelCount -> invoices/new/_components/LevelCount.tsx (was 3343 measured on master 0ecc005dd0; baseline 3338)
  "apps/web/app/(dashboard)/invoices/[id]/page.tsx": 2603, // W-2858: RecordPaymentModal -> [id]/_components/RecordPaymentModal.tsx (was 2831; baseline = measured 2603, below 2810); W-1504 PR-8a: the Void and Unvoid confirm dialogs (with the shared reason field) -> [id]/_components/VoidReasonModals.tsx (was 2869 measured on master cff0be2b84 + the reason wiring; baseline = measured 2810); W-1899 PR-3a: EditPaymentModal -> [id]/_components/EditPaymentModal.tsx, the payment row Edit/Void buttons -> PaymentRowActions.tsx, the shared payment form type -> payment-form.ts, plus the imports only they used (was 3142 measured on master 528f92bb4b; baseline = measured 2849, below 3146, never raised); W-1870 saved feel: Edit -> [id]/_components/BarEditLink.tsx (page was 3177 at its cap on master 11427bc, measures 3171 here; baseline = measured 3171 - 25 headroom = 3146, below master 3152, never raised); W-1870 PR-5: Print/PDF share one BarButton; the local DropdownMenu (shared Radix menu instead), the banner and payments-card Record payment buttons, and the three Edit variants -> one (was 3198 measured on master + #5227; baseline = measured 3152); W-1761 follow-up: WhatsNextBanner -> [id]/_components/WhatsNextBanner.tsx (was 3319; measured 3199)
  "apps/web/app/(dashboard)/settings/page.tsx": 3145, // W-2228 PR-b: team table row actions -> settings/_components/UserRowActions.tsx (was 3148 on master; measured 3145 after merging master; baseline = measured, never raised)
  "apps/web/app/(dashboard)/dashboard/page.tsx": 315, // W-1497 B1: the sections became widgets under dashboard/_widgets (was 914 on master 6c8ec041ea; measured 315)
  "apps/web/app/(dashboard)/orders/_components/CounterSaleScreen.tsx": 2618,
  "apps/web/app/(dashboard)/vendor-bills/page.tsx": 2382, // W-2855: the bill table and phone cards -> vendor-bills/_components/BillsList.tsx (was 2630)
  "apps/web/app/(dashboard)/finance/reports/page.tsx": 2582,
};

function lineCount(abs: string): number {
  const text = fs.readFileSync(abs, "utf8");
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * P10: a web source file this big must have a ratchet row, so the next giant page is caught while it is still
 * one PR's worth of growth, not discovered at 3,500 lines. Tests are left out: they are not the pages.
 */
const WEB_GIANT_LINES = 2500;
const WEB_ROOTS = ["apps/web/app", "apps/web/components", "apps/web/lib", "apps/web/hooks"];

function webSources(relDir: string): string[] {
  const abs = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relDir}/${e.name}`;
    if (e.isDirectory()) out.push(...webSources(rel));
    else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name)) out.push(rel);
  }
  return out;
}

/** Every apps/web source file of {@link WEB_GIANT_LINES}+ lines with no row above. */
function untrackedWebGiants(baseline: Record<string, number>): string[] {
  return WEB_ROOTS.flatMap(webSources)
    .filter((rel) => !(rel in baseline))
    .filter((rel) => lineCount(path.join(REPO_ROOT, rel)) >= WEB_GIANT_LINES)
    .sort();
}

describe("size ratchet — the 23 tracked largest source files never grow past baseline + headroom", () => {
  // 23 = the dashboard page row (W-1497 B1) plus 22 = 15 rows plus P10's seven web giants (the 15th API row, import.service.ts, joined with B1562 PR-1). Before that, 14 not 15: the 15th row was the front
  // door's marketing stylesheet (9941 lines), deleted with the rest of the retired front-door CSS
  // (wave 1b). A ratchet row leaves only when its file does.
  it("tracks exactly 23 files", () => {
    expect(Object.keys(BASELINE)).toHaveLength(23);
  });

  it(`P10: every apps/web source file of ${WEB_GIANT_LINES}+ lines has a ratchet row`, () => {
    // Fix: add the file to BASELINE at its measured line count (wc -l), never a rounded-up figure.
    expect(untrackedWebGiants(BASELINE)).toEqual([]);
  });

  it("P10: the giant finder sees a real untracked giant (not a walker that finds nothing)", () => {
    const tracked = "apps/web/app/(dashboard)/customers/[id]/page.tsx";
    const without = Object.fromEntries(Object.entries(BASELINE).filter(([rel]) => rel !== tracked));
    expect(untrackedWebGiants(without)).toContain(tracked);
  });

  it.each(Object.entries(BASELINE))("%s stays within %i + HEADROOM lines", (rel, baseline) => {
    const max = baseline + HEADROOM;
    const abs = path.join(REPO_ROOT, rel);
    // A missing file must FAIL (renamed/moved without re-pointing the ratchet), never self-skip.
    expect(fs.existsSync(abs)).toBe(true);
    const lines = lineCount(abs);
    if (lines > max) {
      throw new Error(
        `${rel} grew to ${lines} lines (baseline ${baseline} + ${HEADROOM} headroom = ${max}, ` +
          `+${lines - max} over). Move new code to a new module — extract the slice you are ` +
          `changing into its own component/service (a prefactor PR) so this file shrinks or ` +
          `holds flat. Never raise the baseline.`,
      );
    }
    expect(lines).toBeLessThanOrEqual(max);
  });
});
