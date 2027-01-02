/**
 * W-3715: every POST door of the controllers that save a sale, a bill, a payment, a credit or stock either takes a
 * one-time key, with a test that the same key twice makes one row, or stands below with the reason it needs none. A new
 * door fails here until its author names that test or writes the reason. The other controllers are listed as a whole;
 * one that starts to save money or stock moves out of that list.
 */
import fs from "node:fs";
import path from "node:path";

const SRC = path.join(__dirname, "..");

function files(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? files(path.join(dir, e.name))
        : e.name.endsWith(".controller.ts")
          ? [path.join(dir, e.name)]
          : [],
    );
}

/** `file route` of every @Post, and whether its handler reads the Idempotency-Key header. */
function doorsOf(file: string, code: string): { door: string; keyed: boolean }[] {
  const src = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
  const parts = src.split(/^ {2}@(?=(?:Post|Get|Patch|Put|Delete)\()/m).slice(1);
  return parts
    .filter((p) => p.startsWith("Post("))
    .map((p) => ({
      door: `${file} ${/^Post\(\s*(?:"([^"]*)")?/.exec(p)?.[1] ?? ""}`.trim(),
      keyed: /@Headers\(\s*"idempotency-key"\s*\)/i.test(p),
    }));
}

const DOORS = files(SRC).flatMap((f) =>
  doorsOf(path.relative(SRC, f).replace(/\\/g, "/"), fs.readFileSync(f, "utf8")),
);
const fileOf = (door: string) => door.split(" ")[0];

/** Controllers whose POST doors save no sale, bill, payment, credit or stock of a business. */
const NO_MONEY_OR_STOCK = `
auth/auth.controller.ts
authorizations/authorizations.controller.ts
billing/billing-webhook.controller.ts
billing/billing.controller.ts
billing/payment-due.controller.ts
billing/plan-admin.controller.ts
billing/settings-billing.controller.ts
buyer/buyer-admin-merge.controller.ts
buyer/buyer-admin.controller.ts
buyer/buyer-auth.controller.ts
buyer/buyer-merge.controller.ts
buyer/buyer-quote.controller.ts
collections/contact-log.controller.ts
collections/follow-up.controller.ts
crm/crm.controller.ts
customers/customer-address-state.controller.ts
demo-booking/public-demo-booking.controller.ts
documents/receipt.controller.ts
drafts/drafts.controller.ts
drivers/drivers.controller.ts
email/mailbox/mailbox.controller.ts
import/alias.controller.ts
import/resolution.controller.ts
legacy-import/review/item-review.controller.ts
messages/messages.controller.ts
messaging/messaging.controller.ts
notifications/notifications.controller.ts
onboarding/onboarding-tenant.controller.ts
onboarding/onboarding.controller.ts
onboarding/public-onboarding.controller.ts
platform-admin/catchup-admin.controller.ts
platform-admin/pay-request.controller.ts
platform-admin/platform-admin.controller.ts
product-categories/product-categories.controller.ts
products/product-families.controller.ts
products/product-pricing.controller.ts
products/product-units.controller.ts
products/recipes.controller.ts
promotions/promotions.controller.ts
regulated/regulated.controller.ts
restrictions-settings/unknown-state-customers.controller.ts
route-optimization/route-optimization.controller.ts
sales-agents/sales-agents.controller.ts
selling-restrictions-admin/rule-edit.controller.ts
selling-restrictions-admin/rule-targets.controller.ts
selling-restrictions-admin/selling-restrictions-admin.controller.ts
settings-fulfilment/settings-fulfilment.controller.ts
stripe-connect/stripe-connect.controller.ts
suppliers/suppliers.controller.ts
system-config/settings.controller.ts
tenants/public-tenants.controller.ts
tenants/tenants.controller.ts
tobacco/tobacco.controller.ts
tracked-categories/tracked-categories.controller.ts
trips/trips.controller.ts
units/units.controller.ts
users/users.controller.ts
`
  .trim()
  .split("\n");

/** The test that sends one key twice and finds one row, for every door that takes one: `door | spec | test title`. */
const PROOF = `
bookkeeping/bookkeeping.controller.ts expenses | common/create-once-doors.spec.ts | PROVEN
bookkeeping/bookkeeping.controller.ts expenses/bulk | common/create-once-doors.spec.ts | PROVEN
credit-notes/credit-notes.controller.ts | common/create-once-doors.spec.ts | PROVEN
estimates/estimates.controller.ts | common/create-once-doors.spec.ts | PROVEN
estimates/estimates.controller.ts :id/convert | common/create-once-doors.spec.ts | PROVEN
estimates/estimates.controller.ts :id/convert-to-invoice | common/create-once-doors.spec.ts | PROVEN
inventory/inventory.controller.ts purchase-orders | common/create-once-doors.spec.ts | PROVEN
invoices/invoices.controller.ts from-order/:orderId/partial | common/create-once-doors.spec.ts | PROVEN
invoices/invoices.controller.ts :id/duplicate | common/create-once-doors.spec.ts | PROVEN
recurring-invoices/recurring-invoices.controller.ts | common/create-once-doors.spec.ts | PROVEN
sales-agents/commission-statements.controller.ts :id/payouts | common/create-once-doors.spec.ts | PROVEN
returns/credit-memo.controller.ts | returns/inline-returns.service.spec.ts | m-3/N-2: a returnKey already captured
returns/returns.controller.ts inline/capture | returns/inline-returns.service.spec.ts | m-3/N-2: a returnKey already captured
inventory/inventory.controller.ts stock-count/commit | inventory/row354-count-replay-session-level.db.spec.ts | (G1) a true replay
inventory/stock-reset.controller.ts | inventory/stock-reset-request-id.db.spec.ts | T8 the same id twice at once
recurring-invoices/recurring-invoices.controller.ts :id/run | recurring-invoices/recurring-sale.db.spec.ts | W-2594 $name pressed twice with the same date bills once
buyer/buyer.controller.ts orders | buyer/buyer-order-same-key.db.spec.ts | same key on the new-order path: one order
credit-notes/credit-notes.controller.ts :id/apply | credit-notes/credit-note-create-replay.db.spec.ts | L1 (R-1321): apply twice with one key
credit-notes/credit-notes.controller.ts :id/reissue | credit-notes/credit-note-reissue.spec.ts | idempotent replay: the same body returns
customers/customers.controller.ts :id/advance-payments | invoices/payment-idempotency.db.spec.ts | T5 the advance writer
inventory/inventory.controller.ts movements/purchase | inventory/inventory.restock-key.db.spec.ts | R-1: the same key and entry twice
inventory/inventory.controller.ts movements/adjustment | inventory/inventory.adjustment-key.spec.ts | R3: a replay of the same key and body
inventory/inventory.controller.ts products/:id/count | inventory/inventory.count-key.db.spec.ts | A-1: the same key and entry twice
inventory/inventory.controller.ts purchase-orders/:id/receive | inventory/po-receipt-writer.db.spec.ts | same idempotency key twice books stock once
inventory/inventory.controller.ts purchase-orders/:id/charges | inventory/po-charge-writer.spec.ts | same key returns deep-equal JSON with one row
invoices/correction/void-sale.controller.ts :id/void-sale | invoices/correction/void-sale.db.spec.ts | FIX6b the same Idempotency-Key twice
invoices/invoices.controller.ts | invoices/invoice-create-replay.spec.ts | 1. the same key and body twice: one invoice
invoices/invoices.controller.ts payments/record | invoices/payment-idempotency.db.spec.ts | T1 (b) two connections, same key
invoices/invoices.controller.ts :id/payments | invoices/payment-idempotency.db.spec.ts | T4 the per-invoice writer
orders/counter-sale/counter-sale.controller.ts counter-sale | orders/counter-sale/counter-sale.service.spec.ts | the same key twice: createSale replays
orders/counter-sale/pickup-complete.controller.ts :id/pickup-complete | orders/counter-sale/pickup-complete.service.spec.ts | a same-key retry completes the hand-over
orders/orders.controller.ts | orders/orders.scan-hardening.spec.ts | same tenant + same key: one order row
orders/orders.controller.ts sell | orders/orders.create-sale-counter.spec.ts | a replay with a LIVE invoice still resumes
orders/orders.controller.ts sell/finalize | orders/invoice-first-sale.spec.ts | resumes: a PENDING order is not promoted again
refunds/refunds.controller.ts | refunds/refund-writer.db.spec.ts | test 10: the same key twice
returns/returns.controller.ts | returns/returns-idempotency.spec.ts | REG-RET-IDEM-2 a REPLAY with the same key creates nothing
routes/routes.controller.ts :id/stops/:stopId/complete | routes/stop-completion-key.db.spec.ts | I-1 Red. Same key, same body
routes/routes.controller.ts :id/stops/:stopId/complete-with-payment | routes/stop-completion-key.db.spec.ts | I-1 Red. Same key, same body
vendor-bills/vendor-bills.controller.ts | vendor-bills/vendor-bills.create-replay.db.spec.ts | (a) no supplier invoice number: the second send
vendor-bills/vendor-bills.controller.ts payments/record | vendor-bills/vendor-bills.payment-replay.db.spec.ts | (b) a part allocation through payments/record
vendor-bills/vendor-bills.controller.ts :id/receive | vendor-bills/vendor-bills.receive-replay.db.spec.ts | a part receipt sent again is booked once
vendor-bills/vendor-bills.controller.ts :id/payments | vendor-bills/vendor-bills.payment-replay.db.spec.ts | (a) a part payment on a bill`
  .trim()
  .split("\n")
  .map((row) => row.split(" | "));

const BODY_KEY = "the body carries its own one-time id, or the period it bills";

/** Doors with no Idempotency-Key header, by the plain reason. */
const WITHOUT_KEY: Record<string, string> = {
  [BODY_KEY]: `
bookkeeping/bookkeeping.controller.ts expenses/bulk
inventory/inventory.controller.ts stock-count/commit
inventory/stock-reset.controller.ts
recurring-invoices/recurring-invoices.controller.ts :id/run
returns/credit-memo.controller.ts
returns/returns.controller.ts inline/capture`,

  "answers what is already there, or finds nothing left to do": `
bookkeeping/bookkeeping.controller.ts bills/bulk-mark-paid
inventory/inventory.controller.ts purchase-orders/:id/reopen
invoices/invoices.controller.ts from-order/:orderId
invoices/invoices.controller.ts :id/write-off
invoices/invoices.controller.ts :id/reinstate
invoices/invoices.controller.ts :id/price-adjustment
platform-admin/rf-invoices.controller.ts tenants/:id/rf-invoices/issue
sales-agents/commission-statements.controller.ts generate
supplier-statements/supplier-statements.controller.ts :id/apply`,

  "books opening stock, but skips a product whose name, SKU or barcode is there": `
products/products.controller.ts import`,

  "no key yet: the Ledger report's payment form, W-3715 part 3": `
bookkeeping/bookkeeping.controller.ts transactions/:id/payments`,

  "saves nothing, or only a message, a file or a list entry": `
bookkeeping/bookkeeping.controller.ts expense-categories
bookkeeping/bookkeeping.controller.ts mileage-rates
bookkeeping/bookkeeping.controller.ts expenses/:id/receipt
bookkeeping/bookkeeping.controller.ts expenses/:id/extract-items
buyer/buyer.controller.ts invites/:token/accept
buyer/buyer.controller.ts sellers/request
buyer/buyer.controller.ts replenishment/:productId/snooze
buyer/buyer.controller.ts favorites/:productId
buyer/buyer.controller.ts products/:productId/stock-alert
buyer/buyer.controller.ts authorizations
customers/customers.controller.ts
customers/customers.controller.ts tags
customers/customers.controller.ts geocode-all
buyer/buyer.controller.ts orders/:id/items/total
credit-notes/credit-notes.controller.ts :id/send-email
customers/customers.controller.ts :id/account-statement/email
customers/customers.controller.ts :id/prices
customers/customers.controller.ts :id/addresses
customers/customers.controller.ts :id/tags
customers/customers.controller.ts :id/contacts
customers/customers.controller.ts :id/comments
customers/customers.controller.ts :id/portal-invite
customers/customers.controller.ts :id/portal-resend
customers/customers.controller.ts suggest-merge
customers/customers.controller.ts :id/tax-documents
customers/customers.controller.ts :id/documents
inventory/inventory.controller.ts stock-counts
inventory/inventory.controller.ts cost-basis/bulk
inventory/inventory.controller.ts recompute-costs
inventory/inventory.controller.ts suppliers
inventory/inventory.controller.ts purchase-orders/:id/send
inventory/stock-reset.controller.ts preview
invoices/invoices.controller.ts payments/:paymentId/image
invoices/invoices.controller.ts :id/edit-preview
invoices/invoices.controller.ts :id/update-from-order/preview
invoices/invoices.controller.ts :id/send-email
invoices/invoices.controller.ts :id/send-reminder
invoices/payment-allocation.controller.ts payments/preview
orders/counter-sale/counter-park.controller.ts
orders/orders.controller.ts packing-slips
orders/orders.controller.ts :id/items/total
payment-review/payment-review.controller.ts match/preview
products/products.controller.ts
products/products.controller.ts msrp/bulk
products/products.controller.ts :id/family-moves/preview
products/products.controller.ts :id/images
platform-admin/rf-invoices.controller.ts rf-invoices/:id/send
platform-admin/rf-invoices.controller.ts rf-invoices/send
returns/credit-memo.controller.ts quote
returns/returns.controller.ts inline/quote
routes/routes.controller.ts
routes/routes.controller.ts :id/stops
routes/routes.controller.ts :id/stops/:stopId/pod-artifact
supplier-statements/supplier-statements.controller.ts scan
vendor-bills/vendor-bills.controller.ts scan-invoice
vendor-bills/vendor-bills.controller.ts check-duplicate
vendor-bills/vendor-bills.controller.ts product-mappings`,

  "moves one saved record on, so a repeat finds it moved": `
bookkeeping/bookkeeping.controller.ts expenses/batch-status
bookkeeping/bookkeeping.controller.ts expenses/:id/delete
buyer/buyer.controller.ts orders/:id/cancel
credit-notes/credit-notes.controller.ts :id/void
credit-notes/credit-notes.controller.ts :id/void-with-reversal
credit-notes/credit-notes.controller.ts :id/unapply
customers/customers.controller.ts merge
customers/customers.controller.ts batch-delete
customers/customers.controller.ts :id/portal-disconnect
customers/customers.controller.ts :id/portal-approve
customers/customers.controller.ts :id/portal-decline
customers/customers.controller.ts :id/restore
estimates/estimates.controller.ts :id/revert-to-draft
estimates/estimates.controller.ts :id/send
estimates/estimates.controller.ts :id/accept
estimates/estimates.controller.ts :id/decline
estimates/estimates.controller.ts :id/void
inventory/inventory.controller.ts stock-counts/:id/commit
inventory/inventory.controller.ts stock-counts/:id/discard
inventory/inventory.controller.ts purchase-orders/:id/charges/:chargeId/post
inventory/inventory.controller.ts purchase-orders/:id/charges/:chargeId/void
inventory/inventory.controller.ts purchase-orders/:id/close
inventory/inventory.controller.ts purchase-orders/:id/cancel
inventory/stock-reset.controller.ts :id/finish
invoices/advance-bounce.controller.ts :id/advance-payments/:apId/bounce
invoices/correction/void-sale.controller.ts :id/restore-sale
invoices/invoices.controller.ts :id/update-from-order
invoices/invoices.controller.ts :id/send
invoices/invoices.controller.ts :id/void
invoices/invoices.controller.ts :id/revert-to-draft
invoices/invoices.controller.ts :id/change-customer
invoices/invoices.controller.ts :id/unvoid
invoices/invoices.controller.ts :id/reopen
invoices/payment-key-status.controller.ts payments/by-key/:key/resolve
orders/counter-sale/counter-park.controller.ts :id/resume
orders/counter-sale/counter-sale-void.controller.ts counter-sale/:orderId/void
orders/counter-sale/day-close/day-close.controller.ts counter-sale/day-close/:id/reopen
orders/counter-sale/day-close/day-close.controller.ts counter-sale/day-close/:id/report
orders/invoice-issue-sale.controller.ts :id/issue-sale
orders/orders.controller.ts batch-ship
orders/orders.controller.ts :id/review-flags/:flagId/resolve
orders/orders.controller.ts :id/reopen
orders/orders.controller.ts :id/change-requests/:crId/resolve
orders/orders.controller.ts sweep-pending
orders/orders.controller.ts force-consolidate/:customerId
orders/ready-for-pickup.controller.ts :id/ready-for-pickup
payment-requests/buyer-payments.controller.ts requests/:id/cancel
payment-requests/payment-requests.controller.ts :id/approve
payment-requests/payment-requests.controller.ts :id/reject
payment-review/payment-review.controller.ts match/apply
payment-review/payment-review.controller.ts keep
payment-review/payment-review.controller.ts restore
payment-review/payment-review.controller.ts flag
payment-review/payment-review.controller.ts clear-flag
platform-admin/rf-invoices.controller.ts rf-invoices/:id/mark-paid
platform-admin/rf-invoices.controller.ts rf-invoices/:id/reopen
platform-admin/rf-invoices.controller.ts rf-invoices/:id/void
recurring-invoices/recurring-invoices.controller.ts :id/activate
refunds/refunds.controller.ts :id/cancel
returns/returns.controller.ts inline/:id/approve
returns/returns.controller.ts inline/:id/reject
returns/returns.controller.ts inline/:id/refund
returns/returns.controller.ts inline/:id/store-credit
returns/returns.controller.ts inline/:id/cancel
returns/returns.controller.ts parked-restocks/:id/resolve
returns/returns.controller.ts :id/approve
returns/returns.controller.ts :id/reject
returns/returns.controller.ts :id/in-transit
returns/returns.controller.ts :id/receive
returns/returns.controller.ts :id/refund
returns/returns.controller.ts :id/cancel
returns/returns.controller.ts :id/undo
routes/routes.controller.ts :id/settlement
routes/routes.controller.ts :id/stops/:stopId/reopen
sales-agents/commission-statements.controller.ts :id/approve
sales-agents/commission-statements.controller.ts :id/void
vendor-bills/vendor-bills.controller.ts :id/revert-to-draft
vendor-bills/vendor-bills.controller.ts :id/void
vendor-bills/vendor-bills.controller.ts :id/payments/:paymentId/move-to-credit`,

  "not judged by W-3715: outside its doors, for an item of its own": `
buyer/buyer.controller.ts orders/:id/change-requests
buyer/buyer.controller.ts shelf/add-all-low
buyer/buyer.controller.ts templates/:id/reorder
customers/customers.controller.ts :id/advance-payments/:apId/apply
import/batch.controller.ts
import/batch.controller.ts :id/scan
import/batch.controller.ts items/:itemId/resolve
import/batch.controller.ts :id/post
import/import.controller.ts contacts
import/import.controller.ts invoices
import/import.controller.ts payments
import/import.controller.ts expenses
import/import.controller.ts expenses/repair-inventory
import/import.controller.ts products
import/import.controller.ts inventory
import/import.controller.ts expense-suppliers
import/import.controller.ts contacts/mark-supplier-only
import/migration.controller.ts
import/migration.controller.ts :id/stage
import/migration.controller.ts :id/confirm
import/migration.controller.ts :id/undo
inventory/inventory.controller.ts variant-assign
legacy-import/opening-balance/opening-items.controller.ts
legacy-import/stage/legacy-import.controller.ts
legacy-import/stage/legacy-import.controller.ts :id/files
legacy-import/stage/legacy-import.controller.ts :id/start
legacy-import/stage/legacy-import.controller.ts :id/confirm
order-templates/order-templates.controller.ts
order-templates/order-templates.controller.ts :id/items
order-templates/order-templates.controller.ts :id/items/:itemId/lift-suspension
order-templates/order-templates.controller.ts :id/generate
orders/counter-sale/day-close/day-close.controller.ts counter-sale/day-close
orders/counter-sale/drawer/counter-drawer.controller.ts counter-sale/drawer/opening-float
orders/orders.controller.ts :id/change-requests
payment-requests/buyer-payments.controller.ts card
payment-requests/buyer-payments.controller.ts cash
payment-requests/connect-webhook.controller.ts
platform-admin/staff-refund.controller.ts tenants/:id/staff-refunds`,
};
const reasoned = Object.values(WITHOUT_KEY).flatMap((v) => v.trim().split("\n"));

describe("W-3715: every create door has a one-time key, or a reason", () => {
  it("no door saves money or stock without a key or a written reason, and no reason outlives its door", () => {
    const unkeyed = DOORS.filter((d) => !d.keyed && !NO_MONEY_OR_STOCK.includes(fileOf(d.door)));
    expect([...new Set(unkeyed.map((d) => d.door))].sort()).toEqual([...reasoned].sort());
  });

  it("each door with a key names the test that sends one key twice, and that test exists", () => {
    const inBody = WITHOUT_KEY[BODY_KEY].trim().split("\n");
    const proven = PROOF.map(([door]) => door);
    const keyed = DOORS.filter((d) => d.keyed).map((d) => d.door);
    expect([...proven].sort()).toEqual([...new Set([...keyed, ...inBody])].sort());
    const missing = PROOF.filter(([door, file, title]) => {
      const spec = fs.readFileSync(path.join(SRC, file), "utf8");
      return !spec.includes(title === "PROVEN" ? `"${door}": ` : `"${title}`);
    });
    expect(missing).toEqual([]);
  });

  it("a controller listed as saving no money or stock still exists", () => {
    const seen = new Set(DOORS.map((d) => fileOf(d.door)));
    expect(NO_MONEY_OR_STOCK.filter((f) => !seen.has(f))).toEqual([]);
  });

  it("the scan reads a door with and without the key", () => {
    const code = `
  @Post("a")
  // @Headers("idempotency-key")
  a() {}

  @Post()
  b(@Headers("Idempotency-Key") k?: string) {}
`;
    expect(doorsOf("x.controller.ts", code)).toEqual([
      { door: "x.controller.ts a", keyed: false },
      { door: "x.controller.ts", keyed: true },
    ]);
  });
});
