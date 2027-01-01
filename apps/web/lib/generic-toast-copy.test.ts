import { readFileSync } from "fs";
import { join } from "path";
import { handleMutationError } from "./mutation-error-toast";
import {
  API_ERROR_CODES,
  INVOICE_STATUS_VALUES,
  INVOICE_TAX_STATE_STALE_COPY,
} from "@routeflow/types";
import { INVOICE_NOT_PAYABLE_COPY } from "@routeflow/types/payment-refusal-copy";
import { UPDATE_FROM_ORDER_REFUSAL_VALUES } from "@routeflow/types";
import { UFO_REASON_COPY, updateFromOrderCopy } from "./update-from-order-copy";
import { PROMOTIONS_OFF_COPY, codedToastCopy, genericToastCopy } from "./generic-toast-copy";

/**
 * B980: the generic mutation toast shows FIXED copy chosen by code, then status. The raw server
 * message, the axios text and class-validator arrays are never rendered; a number comes from a
 * structured body field; opt-outs and handled codes are unchanged.
 */
// W-2410 (message standard): the fallback for an uncoded refusal says what happened, whether it was saved, and what to do.
const NEUTRAL_409 =
  "This wasn't saved because it clashes with something that already exists or is in use. Check it, then save again.";
const SAVE_400 = "This didn't go through. Check what you entered, then try again.";
const NO_ACCESS_403 = "Your account can't do this. Ask whoever manages your account for access.";
const SERVER_500 =
  "Something went wrong on our side, and this may not have gone through. Refresh to check, then try again.";
const RAW = "secret internal detail: row 42 violates fk_x";
const err = (status: number, data: Record<string, unknown> = {}) => ({
  message: "Request failed with status code " + status,
  response: { status, data: { message: RAW, ...data } },
});

describe("genericToastCopy: SA-1050 write-off refusals", () => {
  it("WRITE_OFF_NOTHING_DUE maps to the nothing-left sentence", () => {
    expect(genericToastCopy(err(409, { code: API_ERROR_CODES.WRITE_OFF_NOTHING_DUE }))).toBe(
      "This invoice has nothing left to write off. Nothing was written off. Refresh the page to see its balance.",
    );
  });
});

describe("genericToastCopy: SA-1050 A-1 delete refusal", () => {
  it("INVOICE_HAS_WRITE_OFF_HISTORY maps to the bad-debt-history sentence, not the neutral 409", () => {
    expect(
      genericToastCopy(err(409, { code: API_ERROR_CODES.INVOICE_HAS_WRITE_OFF_HISTORY })),
    ).toBe("This invoice has a bad-debt history, so it can't be deleted.");
  });
});

describe("genericToastCopy: W-1504 PR-6 void instead of delete", () => {
  it.each([
    [API_ERROR_CODES.INVOICE_ISSUED_USE_VOID, "An issued invoice"],
    [API_ERROR_CODES.BILL_POSTED_USE_VOID, "A received or paid bill"],
  ])(
    "%s: void it if open, and an already-void record is kept (never told to void again)",
    (code, start) => {
      const copy = genericToastCopy(err(409, { code }));
      expect(copy).toContain(start);
      expect(copy).toContain("Void it if it is still open");
      expect(copy).toContain("kept for the record");
    },
  );
});

describe("genericToastCopy: status class", () => {
  it.each([
    [400, SAVE_400],
    [422, SAVE_400],
    [401, "Your session expired. Sign in again."],
    [403, NO_ACCESS_403],
    [404, "That item no longer exists. Refresh and try again."],
    [409, NEUTRAL_409],
    [429, "Too many requests. Wait a moment and try again."],
    [500, SERVER_500],
    [503, SERVER_500],
  ])("status %i", (status, copy) => {
    expect(genericToastCopy(err(status))).toBe(copy);
  });

  it("a 403 with no code says who to ask", () => {
    expect(genericToastCopy(err(403))).toBe(NO_ACCESS_403);
  });

  it("a 500 with no code says it may not have saved and to refresh", () => {
    expect(genericToastCopy(err(500))).toBe(SERVER_500);
  });

  it("a 400 says it didn't go through and a 409 says it wasn't saved", () => {
    expect(genericToastCopy(err(400))).toBe(SAVE_400);
    expect(genericToastCopy(err(409))).toBe(NEUTRAL_409);
  });

  it("an array message (class-validator) is never rendered", () => {
    expect(
      genericToastCopy(err(400, { message: ["name must be a string", "qty must be > 0"] })),
    ).toBe(SAVE_400);
  });

  it("no response (timeout / dropped connection) is the 'couldn't confirm' line", () => {
    expect(genericToastCopy({ message: "Network Error", request: {} })).toMatch(/couldn't confirm/);
  });

  it("a non-error value is the generic line", () => {
    expect(genericToastCopy(undefined)).toBe(SERVER_500);
    expect(genericToastCopy("boom")).toBe(SERVER_500);
  });
});

describe("genericToastCopy: codes users rely on", () => {
  const STOCK = "Some items aren't available in that quantity.";

  it("INSUFFICIENT_STOCK is ONE numberless sentence in every body shape: a count is pieces with no noun and would overstate stock to a box buyer", () => {
    for (const body of [
      { code: "INSUFFICIENT_STOCK", available: 4, requested: 9 },
      { code: "INSUFFICIENT_STOCK", available: 0, requested: 2 },
      {
        code: "INSUFFICIENT_STOCK",
        lines: [{ productId: "p", name: "Mango 5ct", unit: "bag", available: 4, requested: 9 }],
        available: 4,
      },
      {
        code: "INSUFFICIENT_STOCK",
        lines: [
          { productId: "a", available: 1, requested: 3 },
          { productId: "b", available: 0, requested: 2 },
        ],
      },
      {
        code: "INSUFFICIENT_STOCK",
        message: "Not enough stock for X (available: 7, requested: 9).",
      },
      { code: "INSUFFICIENT_STOCK" },
    ]) {
      const copy = genericToastCopy(err(409, body));
      expect(copy).toBe(STOCK);
      expect(copy).not.toMatch(/\d/);
    }
  });

  it("an uncoded stock refusal (order create today, until #2871 lands) falls to the neutral 409 sentence", () => {
    expect(
      genericToastCopy(err(409, { message: "Insufficient stock: X (available: 7, requested: 9)" })),
    ).toBe(NEUTRAL_409);
  });

  it("a bare 409 is neutral: most uncoded 409s are 'already exists / in use', not stale data", () => {
    expect(genericToastCopy(err(409))).toBe(NEUTRAL_409);
    expect(NEUTRAL_409).not.toMatch(/changed while|stale/i);
  });

  it("a plain client Error (no response, no request: a bug or a throw) is the generic line, not 'couldn't confirm'", () => {
    expect(genericToastCopy(new Error("boom"))).toBe(SERVER_500);
    expect(genericToastCopy({ message: "Network Error", request: {} })).toMatch(/couldn't confirm/);
    expect(genericToastCopy({ code: "ECONNABORTED", request: {} })).toMatch(/couldn't confirm/);
  });

  it.each([
    [
      API_ERROR_CODES.UNIT_ARCHIVED,
      "That unit is archived, so nothing was saved. Choose another unit, or restore this one in Settings > Units.",
    ],
    [
      API_ERROR_CODES.UNIT_SIZE_IN_USE,
      "Orders or invoices already use that unit at a different size, so its size can't change. Add a new unit instead.",
    ],
  ])("%s shows its fixed sentence, never the raw 409 text", (code, copy) => {
    expect(genericToastCopy(err(409, { code, message: "raw server text" }))).toBe(copy);
  });

  it("UNITS_RENAME_IN_PROGRESS is neutral (a product save OR a rename can be the blocker) and says to retry (never the raw 409 text)", () => {
    expect(
      genericToastCopy(
        err(409, { code: API_ERROR_CODES.UNITS_RENAME_IN_PROGRESS, message: "raw" }),
      ),
    ).toBe("Another change is in progress. Try again in a moment.");
  });

  it("SA-832 / 453: TENANT_ADMIN_LOCKED shows its fixed sentence, never the raw 409 text or the cause", () => {
    const copy = genericToastCopy(
      err(409, { code: API_ERROR_CODES.TENANT_ADMIN_LOCKED, message: "raw server text" }),
    );
    expect(copy).toBe(
      "This workspace is locked and can't take a payment right now. Please contact support.",
    );
    expect(copy).not.toBe(NEUTRAL_409);
    expect(copy).not.toMatch(/admin_set|administrator/i);
  });

  it("SA-1139: a second Pay's 409 reads as 'already open', not 'wait', and never names October", () => {
    const copy = genericToastCopy(err(409, { code: API_ERROR_CODES.CATCHUP_SESSION_OPEN }));
    expect(copy).toBe(
      "Your payment page is already open. Finish it there, or try again in a moment.",
    );
    expect(copy).not.toMatch(/October|wait for it/i);
  });

  it("SA-733r5: the catch-up refusals show fixed copy, never the server message", () => {
    for (const code of [
      API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP,
      API_ERROR_CODES.CATCHUP_SESSION_OPEN,
      API_ERROR_CODES.CATCHUP_PENDING,
      API_ERROR_CODES.CATCHUP_ADDON_NOT_CARD_BILLABLE,
      API_ERROR_CODES.CATCHUP_ADDON_SNAPSHOT_NOT_CATALOG,
      API_ERROR_CODES.CATCHUP_MANUAL_PERIOD_AHEAD,
      API_ERROR_CODES.CATCHUP_NO_BILLABLE_PRICE,
      API_ERROR_CODES.ACTIVATION_CATCHUP_SESSION_OPEN,
    ]) {
      const copy = genericToastCopy(err(409, { code, message: "raw server text" }));
      expect(copy).not.toContain("raw server text");
      expect(copy).not.toBe(NEUTRAL_409);
    }
    expect(
      genericToastCopy(err(409, { code: API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP })),
    ).toMatch(/billed by invoice, so plan changes go through us/); // AUTOPAY-1 W2.7
    // CATCHUP_MANUAL_PERIOD_AHEAD now means only "a manual activation recorded without a paid period"
    expect(
      genericToastCopy(err(409, { code: API_ERROR_CODES.CATCHUP_MANUAL_PERIOD_AHEAD })),
    ).toMatch(/manual activation recorded without a paid period/);
    expect(
      genericToastCopy(err(409, { code: API_ERROR_CODES.CATCHUP_MANUAL_PERIOD_AHEAD })),
    ).not.toMatch(/part-way/);
  });

  it("SA-774: the card-first plan refusals show fixed copy, never the server message", () => {
    for (const code of [
      API_ERROR_CODES.USE_PLAN_CHANGE,
      API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING,
      API_ERROR_CODES.CHOOSE_PLAN_AT_CHECKOUT,
    ]) {
      const copy = genericToastCopy(err(409, { code, message: "raw server text" }));
      expect(copy).not.toContain("raw server text");
      expect(copy).not.toBe(NEUTRAL_409);
    }
  });

  it("SA-733r7: the dunning refusals show fixed copy, never the server message", () => {
    for (const code of [API_ERROR_CODES.PAYMENT_OVERDUE, API_ERROR_CODES.PAYMENT_STATE_UNKNOWN]) {
      const copy = genericToastCopy(err(409, { code, message: "raw server text" }));
      expect(copy).not.toContain("raw server text");
      expect(copy).not.toBe(NEUTRAL_409);
    }
    expect(genericToastCopy(err(409, { code: API_ERROR_CODES.PAYMENT_OVERDUE }))).toMatch(
      /overdue/,
    );
  });

  it("PAYMENT_NOT_DUE (row 542: pay refused, nothing is due) is fixed copy", () => {
    const copy = genericToastCopy(
      err(409, { code: API_ERROR_CODES.PAYMENT_NOT_DUE, message: "raw server text" }),
    );
    expect(copy).toBe("Nothing is due right now.");
  });

  it("UNCONFIRMED_PAYMENT_SUPERSEDED (W-706: a card payment filled the invoice first) is one fixed plain sentence", () => {
    const copy = genericToastCopy(
      err(409, {
        code: API_ERROR_CODES.UNCONFIRMED_PAYMENT_SUPERSEDED,
        message: "raw server text",
      }),
    );
    expect(copy).toBe(
      "This invoice is already paid. Void this unconfirmed payment, or move it to the customer's credit.",
    );
    expect(copy).not.toMatch(/[–—]/);
  });

  it("PAYMENT_BOUNCED_FINAL (W-1473 C6: a bounced check is final) is one fixed plain sentence", () => {
    const copy = genericToastCopy(
      err(409, { code: API_ERROR_CODES.PAYMENT_BOUNCED_FINAL, message: "raw server text" }),
    );
    expect(copy).toBe(
      "This check bounced, so it can't be reopened. Record the replacement as a new payment.",
    );
    expect(copy).not.toMatch(/[–—]/);
  });

  it("PAYMENT_TERMS_CHANGED (row 542c: the banner's terms no longer hold) is one fixed plain sentence", () => {
    const copy = genericToastCopy(
      err(409, { code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED, message: "raw server text" }),
    );
    expect(copy).toBe("The amount changed. We've refreshed it, please check and try again.");
    expect(copy).not.toMatch(/[–—]/);
  });

  it("PRODUCT_CHANGED_CONCURRENTLY (Row 519) is fixed copy that does not blame a label change", () => {
    const copy = genericToastCopy(err(409, { code: API_ERROR_CODES.PRODUCT_CHANGED_CONCURRENTLY }));
    expect(copy).toBe("This product changed while you were saving it. Reload it and try again.");
  });

  it("PRODUCT_CHAIN_UNREADABLE (H2: a reparent refused on an unreadable family chain) is fixed copy", () => {
    const copy = genericToastCopy(err(409, { code: API_ERROR_CODES.PRODUCT_CHAIN_UNREADABLE }));
    expect(copy).toBe("This product's family chain can't be read.");
    expect(copy).not.toContain(RAW);
  });

  // SA-812a G-1: the units_prices_v2 fail-closed 503. Without a mapped code a 503 reads as the generic "our side" copy.
  it("CUSTOMER_PRICES_UNAVAILABLE (503) says nothing was saved and to retry, never the server message", () => {
    const e = err(503, { code: API_ERROR_CODES.CUSTOMER_PRICES_UNAVAILABLE });
    expect(genericToastCopy(e)).toBe(
      "Customer prices couldn't be loaded. Nothing was saved. Try again in a moment.",
    );
    expect(codedToastCopy(e)).toBe(genericToastCopy(e));
    expect(genericToastCopy(e)).not.toContain(RAW);
    expect(genericToastCopy(e)).not.toMatch(/[–—]/);
  });

  // W-2574: a line save that could not read the invoice switch is refused before any write.
  it("INVOICE_SWITCH_UNREADABLE (503) says nothing was saved and to retry, never the server message", () => {
    const e = err(503, { code: API_ERROR_CODES.INVOICE_SWITCH_UNREADABLE });
    expect(genericToastCopy(e)).toBe(
      "Your settings couldn't be loaded. Nothing was saved. Try again in a moment.",
    );
    expect(codedToastCopy(e)).toBe(genericToastCopy(e));
    expect(genericToastCopy(e)).not.toContain(RAW);
  });

  it("ORDER_LINE_CHANGED is mapped through the shared constant", () => {
    expect(genericToastCopy(err(409, { code: API_ERROR_CODES.ORDER_LINE_CHANGED }))).toMatch(
      /changed while it was being billed/,
    );
  });

  it("LINE_ALREADY_DELIVERED (B1234, staff item save) is fixed copy through the shared constant, never the server message, no dash", () => {
    const copy = genericToastCopy(
      err(409, { code: API_ERROR_CODES.LINE_ALREADY_DELIVERED, message: "raw server text" }),
    );
    expect(copy).toMatch(/delivered line can't be changed or removed.*Nothing was saved/);
    expect(copy).not.toContain("raw server text");
    expect(copy).not.toMatch(/[–—]/);
  });

  it("STOP_DELIVERY_LINES_MISSING (SA-1101, B785) is fixed copy, never the server message", () => {
    const copy = genericToastCopy(
      err(400, { code: API_ERROR_CODES.STOP_DELIVERY_LINES_MISSING, message: "raw server text" }),
    );
    expect(copy).toBe("Enter what was delivered for every line before finishing this stop.");
  });

  it("ORDER_HAS_RETURN (SA-1101 A-3, Deliver again) is A-3's exact sentence, never the server message", () => {
    const copy = genericToastCopy(
      err(409, { code: API_ERROR_CODES.ORDER_HAS_RETURN, message: "raw server text" }),
    );
    expect(copy).toBe(
      "This order has a return. To deliver it again, cancel the return first, or create a new order.",
    );
  });

  it("ORDER_INVOICES_NEED_REVIEW (SA-687, B1659 A-21) shows the fixed review copy, never the server message", () => {
    const copy = genericToastCopy(
      err(409, { code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW, message: "raw server text" }),
    );
    expect(copy).toBe(
      "This order's invoice doesn't match its items. Open the invoice and update it from the order, then try again.",
    );
    // B1659: the old S-23 copy sent people to a dead end; the way out is "Update from order" on the invoice.
    expect(copy).not.toMatch(/void and re-split/i);
  });

  // lens-1636 W-1: the refusal's next step decides the words; the server's text is never shown (B980).
  it.each([
    [
      "CHANGE_INVOICE",
      "This order's invoices can't be updated from the order. Make the change on the invoice itself.",
    ],
    [
      "UPDATE_FROM_ORDER",
      "This order's invoice doesn't match its items. Open the invoice and update it from the order, then try again.",
    ],
    [
      undefined,
      "This order's invoice doesn't match its items. Open the invoice and update it from the order, then try again.",
    ],
  ])(
    "ORDER_INVOICES_NEED_REVIEW with nextStep %s words the step that exists",
    (nextStep, words) => {
      const body = { code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW, message: "raw server text" };
      expect(genericToastCopy(err(409, nextStep ? { ...body, nextStep } : body))).toBe(words);
    },
  );

  it("the duplicate-email sentence maps to the fixed copy", () => {
    expect(genericToastCopy(err(409, { message: "Email or username already taken" }))).toBe(
      "That email is already in use. Use a different email.",
    );
  });

  it.each([
    ["RETURN_REFUND_OVER_LINE_HEADROOM", /more than the invoice line is worth/],
    ["INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED", /already returned. Add a reason/],
    ["INLINE_RETURN_KEY_CONFLICT", /already submitted/],
    ["CREDIT_NOTE_VOID_NOT_EDITABLE", /is void/],
    ["CREDIT_NOTE_OVER_HEADROOM", /more than the source invoice still allows/],
    ["UNIT_AWARE_LINE", /sold by a unit/],
    // SA-804 (1) / B1232: FIFO and LIFO costing are retired.
    ["COSTING_METHOD_RETIRED", /^FIFO and LIFO costing are retired. Pick average cost/],
    ["ORDER_CHANGED_DURING_EDIT", /changed while you were editing/],
    [
      "ORDER_EDIT_INVOICE_HAS_PAYMENTS",
      /has a payment or is closed, so its items can.t change here/,
    ],
    ["DUPLICATE_LINE_ID", /^A line appears twice\. Refresh the page and try again\.$/],
    ["ORDER_BILLING_CHANGED", /billing changed/],
    ["ORDER_EDIT_WOULD_OVERPAY", /overpaid on the invoice/],
    ["ORDER_WITH_CARRIER_NO_CANCEL", /already with the carrier/],
    // B1135: the change-request refusal for an order that has shipped, pinned word for word.
    [
      "ORDER_WITH_CARRIER_NO_CHANGE_REQUEST",
      /^This order has already shipped\. Contact the seller for changes\.$/,
    ],
    ["ORDER_WITH_CARRIER_NO_REDUCE", /Record a return instead of reducing/],
    ["ORDER_WITH_CARRIER_NO_ADD", /Create a new order for the extra items/],
    ["CONCURRENT_UPDATE", /Someone else is updating/],
    // SA-767 L-2.2: a second commit / an edit of a count that is being saved.
    ["STOCK_COUNT_COMMITTING", /^This count is being saved. Try again in a moment.$/],
    ["STOCK_COUNT_SEEDING", /^This count is still being prepared. Try again in a moment.$/],
    // SA-767 r-note 5 SA-3: the fallback toast (the count screens show the session name themselves).
    [
      "PRODUCT_IN_OPEN_COUNT",
      /^This product is already in another open count. Remove it from that count or finish that count, then try again.$/,
    ],
    ["BARCODE_TAKEN", /barcode/],
    ["ADDON_GATE", /isn't included in your current plan/],
    // M11: the stackable add-on quantity refusals
    ["ADDON_QUANTITY_CHANGED", /^Your add-on changed since this page loaded\. Check the new total/],
    ["ADDON_QUANTITY_NOT_INCREASED", /would not add any more/],
    ["ADDON_NOT_STACKABLE", /only be turned on once per workspace/],
    ["ADDON_RAISE_UNBILLED_ROW", /isn't billed on your subscription yet/],
  ])("%s", (code, re) => {
    const copy = genericToastCopy(err(409, { code }));
    expect(copy).toMatch(re);
    expect(copy).not.toContain(RAW);
  });

  it("the order-linked duplicate refusal (no code) maps by its exact sentence; a near-miss does not", () => {
    expect(
      genericToastCopy(
        err(400, {
          message:
            "Cannot duplicate an order-linked invoice. Create a new invoice or issue a credit memo instead.",
        }),
      ),
    ).toMatch(/came from an order/);
    expect(
      genericToastCopy(
        err(400, { message: "Cannot duplicate an order-linked invoice. Also: " + RAW }),
      ),
    ).toBe(SAVE_400);
  });

  it("O1: the 1-piece naming refusal (uncoded 400) says what to do, with the tenant's piece name, not 'Some details aren't valid'", () => {
    const one = (label: string) => `A 1-piece unit is always named "${label}".`;
    expect(genericToastCopy(err(400, { message: one("Piece") }))).toBe(
      "A 1-piece unit is always called Piece. Rename it to Piece, or give it more than one piece.",
    );
    expect(codedToastCopy(err(400, { message: one("Each") }))).toBe(
      "A 1-piece unit is always called Each. Rename it to Each, or give it more than one piece.",
    );
    // a near-miss, or a label that is not a plain short name, is never echoed
    expect(genericToastCopy(err(400, { message: one("<b>x</b>") }))).toBe(SAVE_400);
    expect(genericToastCopy(err(400, { message: one("Piece") + " " + RAW }))).toBe(SAVE_400);
  });

  it("O1: a base name with accents or non-Latin letters keeps the specific copy", () => {
    const one = (label: string) => `A 1-piece unit is always named "${label}".`;
    expect(genericToastCopy(err(400, { message: one("Pièce") }))).toBe(
      "A 1-piece unit is always called Pièce. Rename it to Pièce, or give it more than one piece.",
    );
    expect(genericToastCopy(err(400, { message: one("Stück") }))).toBe(
      "A 1-piece unit is always called Stück. Rename it to Stück, or give it more than one piece.",
    );
    expect(genericToastCopy(err(400, { message: one("件") }))).toMatch(/always called 件\./);
    // markup and control characters are still never echoed
    expect(genericToastCopy(err(400, { message: one("Pièce<b>") }))).toBe(SAVE_400);
  });

  describe("B986: coded refusals that tell the user what to fix (never less actionable than the server sentence)", () => {
    it("ALLOCATIONS_EXCEED_PAYMENT names the two amounts from the STRUCTURED fields, never the message", () => {
      const copy = genericToastCopy(
        err(400, { code: "ALLOCATIONS_EXCEED_PAYMENT", allocatedTotal: 150.5, totalAmount: 100 }),
      );
      expect(copy).toBe(
        "The allocations add up to $150.50, more than the $100.00 payment. Lower an allocation or raise the payment amount.",
      );
      expect(genericToastCopy(err(400, { code: "ALLOCATIONS_EXCEED_PAYMENT" }))).toBe(
        "The allocations add up to more than the payment. Lower an allocation or raise the payment amount.",
      );
      expect(
        genericToastCopy(
          err(400, { code: "ALLOCATIONS_EXCEED_PAYMENT", allocatedTotal: "x", totalAmount: 1 }),
        ),
      ).not.toMatch(/\$/);
    });

    it("UNLINKED_ITEMS (with lines, and the empty bill) says what to do", () => {
      expect(
        genericToastCopy(
          err(409, { code: API_ERROR_CODES.UNLINKED_ITEMS, unlinkedItems: [{ id: "i" }] }),
        ),
      ).toBe(
        "Some bill lines aren't linked to a product, so they won't update inventory or costs. Link them, or confirm to receive the bill anyway.",
      );
      expect(
        genericToastCopy(err(409, { code: API_ERROR_CODES.UNLINKED_ITEMS, unlinkedItems: [] })),
      ).toBe(
        "This bill has no line items, so receiving it won't update inventory or costs. Add the lines first.",
      );
    });

    it("row 648: the vendor bill refusals say what happened and what to do", () => {
      expect(genericToastCopy(err(400, { code: API_ERROR_CODES.BILL_NOT_EDITABLE }))).toBe(
        "Nothing was saved. A void bill can't be changed. On a received or paid bill, lines, costs, tax, supplier and bill date are locked. Revert it to draft to change them.",
      );
      expect(genericToastCopy(err(400, { code: API_ERROR_CODES.BILL_PO_SUPPLIER_LOCKED }))).toBe(
        "This bill is linked to a purchase order, so its supplier can't be changed. Nothing was saved. Choose the original supplier, then save again.",
      );
      expect(genericToastCopy(err(400, { code: API_ERROR_CODES.BILL_NEVER_RECEIVED }))).toBe(
        "This bill was never received, so there is no stock or cost to revert. Its payments keep it out of draft.",
      );
      expect(genericToastCopy(err(409, { code: API_ERROR_CODES.BILL_TAX_UNKNOWN }))).toBe(
        "This bill's tax wasn't recorded separately, so it can't be changed on its own. Edit the lines and the tax together.",
      );
      expect(genericToastCopy(err(400, { code: API_ERROR_CODES.BILL_NEEDS_A_LINE }))).toBe(
        "A bill needs at least one line. Void or delete it instead.",
      );
    });

    it("row 648: RECEIVE_EXCEEDS_OUTSTANDING names the product and both quantities from structured fields", () => {
      expect(
        genericToastCopy(
          err(400, {
            code: API_ERROR_CODES.RECEIVE_EXCEEDS_OUTSTANDING,
            productName: "Widget 24pk",
            requested: "5",
            outstanding: "2.5",
          }),
        ),
      ).toBe("Can't receive 5 of Widget 24pk: only 2.5 still outstanding.");
      // Never the server message, and a malformed field falls back to the numberless line.
      const fallback = genericToastCopy(
        err(400, {
          code: API_ERROR_CODES.RECEIVE_EXCEEDS_OUTSTANDING,
          productName: "Widget",
          requested: "<b>5</b>",
          outstanding: "2",
        }),
      );
      expect(fallback).toBe("You can't receive more than is still outstanding on a line.");
      expect(fallback).not.toContain(RAW);
    });

    it("PACK_SIZE_UNKNOWN keeps the 'confirm as loose pieces' option", () => {
      expect(genericToastCopy(err(409, { code: API_ERROR_CODES.PACK_SIZE_UNKNOWN }))).toBe(
        "Some lines don't have a pack size yet. Set each line's pack size, or confirm them as loose pieces, then try again.",
      );
    });

    describe("DUPLICATE_VENDOR_BILL: points at the existing bill, never teaches a bypass", () => {
      const dup = (duplicate: unknown) =>
        err(409, { code: API_ERROR_CODES.DUPLICATE_VENDOR_BILL, duplicate });
      it("names the existing bill from the STRUCTURED field", () => {
        expect(genericToastCopy(dup({ billNumber: "BILL-0012", status: "RECEIVED" }))).toBe(
          "This bill is already recorded as BILL-0012. Open it instead.",
        );
      });
      it("a DRAFT match says to finish receiving it", () => {
        expect(genericToastCopy(dup({ billNumber: "BILL-0013", status: "DRAFT" }))).toBe(
          "This bill is already saved as draft BILL-0013. Open it to finish receiving instead of creating a second bill.",
        );
      });
      it("without a usable bill number it still says to open the existing bill", () => {
        for (const d of [undefined, {}, { billNumber: 12 }, { billNumber: "<b>x</b> " + RAW }])
          expect(genericToastCopy(dup(d))).toBe(
            "This bill is already recorded. Open the existing bill instead.",
          );
      });
      it("never suggests changing the invoice number (it would defeat the duplicate guard)", () => {
        for (const d of [undefined, { billNumber: "B1", status: "DRAFT" }, { billNumber: "B1" }])
          expect(genericToastCopy(dup(d))).not.toMatch(/change the invoice number/i);
      });
    });

    it.each([
      [
        'A category named "Snacks" already exists.',
        "A category with that name already exists. Choose a different name.",
      ],
      [
        'A subcategory named "Cigars" already exists in this section.',
        "A subcategory with that name already exists. Choose a different name.",
      ],
      [
        'A product named "Widget" already exists',
        "A product with that name already exists. Choose a different name.",
      ],
      ["SKU already exists", "That SKU is already used by another product. Use a different SKU."],
      [
        "Barcode already exists",
        "That barcode is already used by another product. Use a different barcode.",
      ],
    ])("the duplicate 409 %s is a fixed sentence that says what to change", (message, copy) => {
      expect(genericToastCopy(err(409, { message }))).toBe(copy);
      expect(genericToastCopy(err(400, { message }))).toBe(copy);
    });

    it.each([
      [
        "No email address on file for this customer. Provide an email address.",
        "No email address on file for this customer. Provide an email address.",
      ],
      [
        "This order has returns recorded against it. Delete those returns first.",
        "This order has returns recorded against it. Delete those returns first.",
      ],
      [
        "Only DRAFT, PENDING, or CANCELLED orders can be deleted. This order is DELIVERED.",
        "Only draft, pending or cancelled orders can be deleted. Cancel this order first if it's still open.",
      ],
    ])(
      "B986-7: the actionable delete / email refusal %s keeps a fixed sentence",
      (message, copy) => {
        expect(genericToastCopy(err(400, { message }), "SURFACE")).toBe(copy);
        expect(genericToastCopy(err(409, { message }), "SURFACE")).toBe(copy);
      },
    );

    it("a delete refusal with a status outside the closed list, or extra text, is not trusted", () => {
      expect(
        genericToastCopy(
          err(400, {
            message:
              "Only DRAFT, PENDING, or CANCELLED orders can be deleted. This order is " + RAW,
          }),
          "SURFACE",
        ),
      ).toBe("SURFACE");
    });

    it("a duplicate sentence that echoes user text or names another noun is NOT trusted", () => {
      expect(genericToastCopy(err(409, { message: 'A secret named "x" already exists.' }))).toBe(
        NEUTRAL_409,
      );
      expect(
        genericToastCopy(err(409, { message: 'A category named "x" already exists. ' + RAW })),
      ).toBe(NEUTRAL_409);
    });
  });

  describe("B986-7 Opus: coded refusals are mapped with actionable sentences; codedToastCopy is null for the rest", () => {
    const code = (c: string, extra: object = {}) => err(409, { code: c, message: RAW, ...extra });
    it.each([
      ["UNIT_NOT_OFFERED", /unit isn't offered for this product.*another unit.*admin/],
      ["EMAIL_NOT_CONFIGURED", /Email isn't set up.*Settings → Email/],
      ["EMAIL_SEND_FAILED", /email couldn't be sent.*Settings → Email/],
      [
        "EMAIL_SEND_THROTTLED",
        /^Too many email tries for this one just now\. Wait 15 minutes, then send it again\.$/,
      ],
      ["INVALID_LINE_SPLIT", /line split isn't valid.*quantities/],
      ["SOURCE_LINE_AMBIGUOUS", /more than one line.*order lines directly/],
      ["SOURCE_LINE_INVALID", /pack size or price isn't valid/],
      ["LINE_PACK_UNDERIVABLE", /no pack size.*next delivery.*Set its pack size/],
      [
        "STORED_LINE_PACK_UNREADABLE",
        /pack size can't be read from the sale.*total wasn't changed.*return or a credit memo/,
      ],
      ["RECIPE_PACK_MISMATCH", /recipe's pack size differs.*match/],
      ["COMPOSITION_CORRUPT", /mixed-pack composition is inconsistent.*pack split/],
      ["ORDER_BELOW_RETURN_CREDIT", /can't drop below the credit already issued.*returns/],
      ["UNIT_AWARE_LINE_UNVERIFIABLE", /lines couldn't be verified.*Ask an admin/],
      ["CHANGE_REQUEST_PACK_CHANGED", /pack size changed.*Choose Decline/],
      // SA-1173 T2: the approver's sentence, never the buyer cart copy
      ["CHANGE_REQUEST_SPLIT_MISMATCH", /quantity and box count don't match.*Choose Decline/],
      ["INVOICE_CHANGED_CONCURRENTLY", /invoice changed.*Refresh and try again/],
      [
        "INVOICE_TAX_STATE_STALE",
        /stored tax can't be recalculated safely.*Issue a credit memo/, // the no-path default
      ],
      [
        "INVOICE_TOTAL_BELOW_PAID",
        /total below what is already paid or credited.*change the lines or discount/,
      ],
      ["FAMILY_NOT_PRICEABLE", /family can't be priced or promoted.*variants/],
      ["VARIANT_NAME_PREFIX_ONLY", /can't be just the product name.*what makes it different/],
      // SA-770: the overdue list refuses past its id cap (422) and says how to narrow it.
      ["OVERDUE_FILTER_TOO_BROAD", /Too many invoices are overdue.*customer/],
      ["REMINDER_NO_BALANCE_DUE", /no balance due.*nothing to remind/],
      ["REMINDER_NOT_ISSUED", /issued and is still unpaid/],
      ["REMINDER_OPENING_INVOICE", /Opening balances imported from your old system.*reminders/],
    ])("%s", (c, re) => {
      const copy = genericToastCopy(code(c));
      expect(copy).toMatch(re);
      expect(copy).not.toContain(RAW);
      expect(codedToastCopy(code(c))).toBe(copy);
    });

    it("the plan-limit 403 ('Selling by unit') gets the plan sentence, not 'permission'", () => {
      const e = err(403, { message: "Selling by unit is not included in this plan." });
      expect(genericToastCopy(e)).toBe("Selling by unit isn't included in your current plan.");
      expect(codedToastCopy(e)).toBe("Selling by unit isn't included in your current plan.");
    });

    it("codedToastCopy is NULL for an uncoded refusal, an unknown code, a plain error and a status-only failure", () => {
      for (const e of [
        err(409),
        err(400, { message: "Cannot cancel an order with paid invoices" }),
        err(409, { code: "SOMETHING_NEW" }),
        new Error("boom"),
        err(500),
        err(403),
        undefined,
      ])
        expect(codedToastCopy(e)).toBeNull();
    });

    it("codedToastCopy still maps safe-text, plan gates, stock, known sentences and credit limit", () => {
      expect(
        codedToastCopy(err(400, { code: "TEXT_CELL_FORMULA_LEAD", field: "businessName" })),
      ).toMatch(/Business name/);
      expect(codedToastCopy(err(403, { code: "PLAN_GATE", flag: "x" }))).toBe(
        "This isn't included in your current plan.",
      );
      expect(codedToastCopy(err(409, { code: "INSUFFICIENT_STOCK" }))).toMatch(/aren't available/);
      expect(
        codedToastCopy(err(409, { code: "CREDIT_LIMIT_EXCEEDED", limit: 1, exposure: 2 })),
      ).toMatch(/credit limit/);
      expect(codedToastCopy(err(400, { message: 'A category named "x" already exists.' }))).toMatch(
        /already exists/,
      );
    });
  });

  describe("surfaceRefusal (B986-7)", () => {
    const FIX = "The order couldn't be created. Check the customer and lines, then try again.";
    it("replaces the status copy for an UNCODED 400 / 409 / 422 only", () => {
      for (const status of [400, 409, 422]) expect(genericToastCopy(err(status), FIX)).toBe(FIX);
      expect(genericToastCopy(err(500), FIX)).toBe(SERVER_500);
      expect(genericToastCopy(err(403), FIX)).toBe(NO_ACCESS_403);
      expect(genericToastCopy(err(404), FIX)).toBe(
        "That item no longer exists. Refresh and try again.",
      );
    });
    it("never overrides a coded refusal, a known sentence, a safe-text refusal or the stock sentence", () => {
      expect(genericToastCopy(err(409, { code: "INSUFFICIENT_STOCK" }), FIX)).toBe(
        "Some items aren't available in that quantity.",
      );
      expect(genericToastCopy(err(409, { code: API_ERROR_CODES.PACK_SIZE_UNKNOWN }), FIX)).toMatch(
        /pack size/,
      );
      expect(
        genericToastCopy(err(409, { message: 'A category named "x" already exists.' }), FIX),
      ).toMatch(/already exists/);
      expect(
        genericToastCopy(err(400, { code: "TEXT_CELL_FORMULA_LEAD", field: "businessName" }), FIX),
      ).toMatch(/Business name can't start/);
    });
    it("never shows the server message, with or without a surface sentence", () => {
      expect(genericToastCopy(err(409), FIX)).not.toContain(RAW);
    });
  });

  it("a plan gate is the plan copy; PLAN_GATE_UNAVAILABLE falls through to the status copy", () => {
    expect(genericToastCopy(err(403, { code: "PLAN_GATE", flag: "x" }))).toBe(
      "This isn't included in your current plan.",
    );
    expect(genericToastCopy(err(403, { code: "PLAN_GATE_UNAVAILABLE" }))).toBe(NO_ACCESS_403);
  });

  it("an unknown code falls to the status copy, never the message", () => {
    expect(genericToastCopy(err(409, { code: "SOMETHING_NEW" }))).toBe(NEUTRAL_409);
  });
});

describe("handleMutationError: opt-outs and handled codes are unchanged (B980)", () => {
  const run = (e: unknown, mutation: { meta?: Record<string, unknown> } | undefined) => {
    const toast = jest.fn();
    handleMutationError(e, mutation, toast, { push: jest.fn() });
    return toast;
  };

  it.each([
    [400, {}],
    [409, { code: "INSUFFICIENT_STOCK", available: 1 }],
    [500, { code: "X" }],
    [403, { code: "ADDON_GATE" }],
    [400, { code: "TEXT_CELL_FORMULA_LEAD", field: "businessName" }],
  ])("localErrorToast opts out for status %i %j", (status, data) => {
    expect(
      run(err(status as number, data as Record<string, unknown>), {
        meta: { localErrorToast: true },
      }),
    ).not.toHaveBeenCalled();
  });

  it("HANDLED_CODES are still swallowed", () => {
    for (const code of ["MERGE_CHOICE_REQUIRED", "SELLING_RESTRICTED", "CREDIT_LIMIT_EXCEEDED"])
      expect(run(err(409, { code }), undefined)).not.toHaveBeenCalled();
  });

  it("an ordinary failure toasts once, with fixed copy, never the raw text", () => {
    const toast = run(err(409, { code: "INSUFFICIENT_STOCK", available: 3 }), undefined);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({
      title: "Some items aren't available in that quantity.",
      variant: "error",
    });
    expect(JSON.stringify(toast.mock.calls)).not.toContain(RAW);
  });

  it("W-G2 (SA-1032): a 403 PROMOTIONS_OFF toasts the mapped sentence once, never the server text or the permission line", () => {
    const toast = run(err(403, { code: API_ERROR_CODES.PROMOTIONS_OFF }), undefined);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({ title: PROMOTIONS_OFF_COPY, variant: "error" });
    expect(PROMOTIONS_OFF_COPY).toBe(
      "Promotions are turned off for this business. Customers don't see them, and new orders don't use them. Past orders keep their promotion prices.",
    );
    expect(JSON.stringify(toast.mock.calls)).not.toContain(RAW);
    expect(JSON.stringify(toast.mock.calls)).not.toContain("You don't have permission");
  });
});

describe("handleMutationError with a predicate localErrorToast (B986-7)", () => {
  const e400 = {
    response: { status: 400, data: { code: "TEXT_CELL_FORMULA_LEAD", field: "businessName" } },
  };
  const e500 = { response: { status: 500, data: { message: "db down" } } };
  const run = (e: unknown, local: unknown) => {
    const toast = jest.fn();
    handleMutationError(e, { meta: { localErrorToast: local } }, toast, { push: jest.fn() });
    return toast;
  };
  it("a predicate that matches skips the toast; one that does not shows it once", () => {
    expect(run(e400, () => true)).not.toHaveBeenCalled();
    expect(run(e500, () => false)).toHaveBeenCalledTimes(1);
    expect(
      run(e500, (e: unknown) => (e as { response: { status: number } }).response.status === 400),
    ).toHaveBeenCalledTimes(1);
  });
});

describe("B986-7 fold: codes #3051 registered are spelled through API_ERROR_CODES, never as bare keys or literals", () => {
  const src = readFileSync(join(__dirname, "generic-toast-copy.ts"), "utf8");
  const REGISTERED = [
    "UNIT_NOT_OFFERED",
    "INVALID_LINE_SPLIT",
    "SOURCE_LINE_AMBIGUOUS",
    "SOURCE_LINE_INVALID",
    "LINE_PACK_UNDERIVABLE",
    "STORED_LINE_PACK_UNREADABLE",
    "RECIPE_PACK_MISMATCH",
    "COMPOSITION_CORRUPT",
    "ORDER_BELOW_RETURN_CREDIT",
    "UNIT_AWARE_LINE_UNVERIFIABLE",
    "CHANGE_REQUEST_PACK_CHANGED",
    "INVOICE_CHANGED_CONCURRENTLY",
    "INVOICE_TAX_STATE_STALE",
    "INVOICE_TOTAL_BELOW_PAID",
    "LINE_ALREADY_DELIVERED",
    "ORDER_HAS_RETURN",
  ];
  it.each(REGISTERED)("%s is a computed [API_ERROR_CODES.X] key", (code) => {
    expect(src).toContain(`[API_ERROR_CODES.${code}]:`);
    expect(src).not.toMatch(new RegExp(`^\\s+${code}:`, "m"));
  });
  it("CREDIT_LIMIT_EXCEEDED is compared through the constant", () => {
    expect(src).toContain("code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED");
    expect(src).not.toMatch(/["'`]CREDIT_LIMIT_EXCEEDED["'`]/);
  });
});

describe("P-4: ORDER_EDIT_WOULD_OVERPAY", () => {
  it("is fixed copy, never the server sentence", () => {
    const copy = genericToastCopy(err(409, { code: "ORDER_EDIT_WOULD_OVERPAY", excess: 5 }));
    expect(copy).toMatch(/overpaid/);
    expect(copy).not.toContain(RAW);
  });
});

describe("SELLER_UNAVAILABLE (a buyer write toward a paused seller)", () => {
  const body = {
    code: API_ERROR_CODES.SELLER_UNAVAILABLE,
    message: "This seller isn't taking online orders right now. Please check back soon.",
  };
  const SELLER_COPY =
    "This seller isn't taking online orders right now. Please check back soon or contact them.";

  it("is the seller-unavailable copy, never the generic permission line", () => {
    expect(genericToastCopy(err(403, body))).toBe(SELLER_COPY);
    expect(codedToastCopy(err(403, body))).toBe(SELLER_COPY);
    expect(genericToastCopy(err(403, body))).not.toMatch(/permission/i);
  });

  it("the app-wide handler toasts it once with that copy", () => {
    const toast = jest.fn();
    handleMutationError(err(403, body), { meta: undefined }, toast, { push: jest.fn() });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({ title: SELLER_COPY, variant: "error" });
  });

  it("a plain 403 keeps the permission line (unchanged)", () => {
    expect(genericToastCopy(err(403, { message: "Forbidden" }))).toBe(NO_ACCESS_403);
  });
});

describe("SA-778: a billing action refused in a support session", () => {
  const SUPPORT_COPY =
    "This action isn't available in a support session. Ask the account admin to do it.";
  const body = {
    code: API_ERROR_CODES.IMPERSONATION_NOT_ALLOWED,
    message: "This action isn't available in a support session. Ask the account admin to do it.",
  };

  it("is fixed copy, not the generic permission line and not the raw server message", () => {
    expect(genericToastCopy(err(403, body))).toBe(SUPPORT_COPY);
    expect(codedToastCopy(err(403, body))).toBe(SUPPORT_COPY);
    expect(genericToastCopy(err(403, { ...body, message: RAW }))).toBe(SUPPORT_COPY);
    expect(genericToastCopy(err(403, body))).not.toMatch(/permission/i);
  });

  it("the app-wide handler toasts it once with that copy", () => {
    const toast = jest.fn();
    handleMutationError(err(403, body), { meta: undefined }, toast, { push: jest.fn() });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({ title: SUPPORT_COPY, variant: "error" });
  });
});

describe("CQ-06: a license refusal (409 REGULATED_AUTH_REQUIRED) says what is wrong and the next step", () => {
  const licenseErr = (blockedCategories: unknown) =>
    err(409, { code: API_ERROR_CODES.REGULATED_AUTH_REQUIRED, blockedCategories });

  it("is mapped by code, never the neutral 409 sentence or the server message", () => {
    const copy = genericToastCopy(
      licenseErr([{ trackedCategoryId: "c", categoryName: "Alcohol", reason: "EXPIRED" }]),
    );
    expect(copy).toBe(
      "This sale includes regulated items (Alcohol), and the customer's license has expired. Renew it on the customer's Licenses tab, then try again.",
    );
    expect(copy).not.toBe(NEUTRAL_409);
    expect(copy).not.toContain(RAW);
  });

  it("codedToastCopy recognises it (so a surface with its own fallback shows it, not the fallback)", () => {
    expect(
      codedToastCopy(
        licenseErr([{ trackedCategoryId: "c", categoryName: "Alcohol", reason: "NO_AUTH" }]),
      ),
    ).toContain("no verified license on file");
  });

  it("a body with no categories still gets the license sentence", () => {
    expect(genericToastCopy(licenseErr(undefined))).toContain("Licenses tab");
  });
});

describe("a selling-restriction refusal (409 SELLING_RESTRICTED) in a dialog with no blocked-lines panel", () => {
  const restricted = (blockedLines: unknown) =>
    err(409, { code: API_ERROR_CODES.SELLING_RESTRICTED, blockedLines });

  it("says what is wrong and the next step, never the neutral 409 sentence", () => {
    const copy = genericToastCopy(
      restricted([{ productId: "p", productName: "Item", reason: "STATE_BAN", message: "" }]),
    );
    expect(copy).toBe(
      "This sale includes an item that can't be sold to this customer under your selling restrictions. Remove the item or change the customer, then try again.",
    );
    expect(copy).not.toBe(NEUTRAL_409);
    expect(copy).not.toContain(RAW);
  });

  it("an undeterminable state says so and what to do", () => {
    const copy = genericToastCopy(
      restricted([
        { productId: "p", productName: "Item", reason: "INDETERMINATE_ADDRESS", message: "" },
      ]),
    );
    expect(copy).toContain("can't tell which state");
    expect(copy).toContain("Choose a customer with an address on file");
  });

  it("a body with no lines still gets the sentence", () => {
    expect(genericToastCopy(restricted(undefined))).toContain("selling restrictions");
  });
});

describe("row 510: the staff restriction codes have fixed copy", () => {
  it("RESTRICTION_WARNING and RESTRICTION_OVERRIDE_REASON_INVALID are never the neutral status sentence, never the raw text", () => {
    for (const [status, code] of [
      [409, API_ERROR_CODES.RESTRICTION_WARNING],
      [400, API_ERROR_CODES.RESTRICTION_OVERRIDE_REASON_INVALID],
    ] as const) {
      const copy = genericToastCopy(err(status, { code }));
      expect(copy).not.toBe(NEUTRAL_409);
      expect(copy).not.toContain(RAW);
      expect(codedToastCopy(err(status, { code }))).toBe(copy);
    }
    expect(
      genericToastCopy(err(400, { code: API_ERROR_CODES.RESTRICTION_OVERRIDE_REASON_INVALID })),
    ).toBe("Give a reason of 3 to 200 characters to sell a restricted item.");
  });

  it("RESTRICTION_WARNING is handled by the dialog: the global handler stays silent", () => {
    const toast = jest.fn();
    handleMutationError(err(409, { code: API_ERROR_CODES.RESTRICTION_WARNING }), undefined, toast, {
      push: jest.fn(),
    });
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("SA-814g: 409 INVOICE_TAX_STATE_STALE copy follows the kind of invoice that refused", () => {
  const stale = (data: Record<string, unknown> = {}) =>
    err(409, { code: API_ERROR_CODES.INVOICE_TAX_STATE_STALE, ...data });

  it("an order-linked DRAFT says to create it again from the order, never 'Re-save the invoice lines'", () => {
    const copy = genericToastCopy(stale({ path: "DRAFT_ORDER" }));
    expect(copy).toBe(INVOICE_TAX_STATE_STALE_COPY.DRAFT_ORDER);
    expect(copy).toMatch(/Create it again from the order, or contact support/);
    expect(copy).not.toMatch(/Re-save/);
    expect(copy).not.toContain(RAW);
  });

  it("a manual DRAFT says to create the draft again", () => {
    const copy = genericToastCopy(stale({ path: "DRAFT_MANUAL" }));
    expect(copy).toBe(INVOICE_TAX_STATE_STALE_COPY.DRAFT_MANUAL);
    expect(copy).toMatch(/Create the draft again, or contact support/);
  });

  it("an issued invoice points at a credit note", () => {
    const copy = genericToastCopy(stale({ path: "ISSUED" }));
    expect(copy).toBe(INVOICE_TAX_STATE_STALE_COPY.ISSUED);
    expect(copy).toMatch(/Issue a credit memo or contact support/);
  });

  it("a body with no (or an unknown) path gets the issued sentence, which claims nothing about drafts", () => {
    expect(genericToastCopy(stale())).toBe(INVOICE_TAX_STATE_STALE_COPY.ISSUED);
    expect(genericToastCopy(stale({ path: "SOMETHING_NEW" }))).toBe(
      INVOICE_TAX_STATE_STALE_COPY.ISSUED,
    );
  });

  it("codedToastCopy recognises it on every path", () => {
    expect(codedToastCopy(stale({ path: "DRAFT_MANUAL" }))).toBe(
      INVOICE_TAX_STATE_STALE_COPY.DRAFT_MANUAL,
    );
  });
});

describe("SA-1093: a document received before its units per box were set", () => {
  const refusal = (document: string) => ({
    response: { status: 409, data: { code: API_ERROR_CODES.RECEIVED_BEFORE_PACK, document } },
  });

  it("a bill names its void, a purchase order keeps its stock", () => {
    expect(genericToastCopy(refusal("bill"))).toBe(
      "This bill was received before its units per box were set. To change it, void it and enter a new bill.",
    );
    expect(genericToastCopy(refusal("purchase-order"))).toBe(
      "This purchase order was received before its units per box were set. Save the edit without changing stock.",
    );
  });
});

describe("SA-1093: an open line in its own unit", () => {
  const refusal = (orderNumber?: string) => ({
    response: { status: 409, data: { code: API_ERROR_CODES.PACK_OPEN_LINES, orderNumber } },
  });

  it("names the order, and has a sentence without one", () => {
    expect(genericToastCopy(refusal("ORD-7"))).toBe(
      "Order ORD-7 has a line in its own unit. Finish or cancel the order first, or choose pieces.",
    );
    expect(genericToastCopy(refusal())).toBe(
      "An open order has a line in its own unit. Finish or cancel the order first, or choose pieces.",
    );
  });
});

describe("SA-1091 AC-16: the app-wide toast names the room left on an order-wide over-credit", () => {
  it.each(["RETURN_REFUND_OVER_LINE_HEADROOM", "CREDIT_NOTE_OVER_HEADROOM"])(
    "%s with orderBound and remaining shows the amount, never the server text",
    (code) => {
      const err = {
        response: {
          status: 409,
          data: { code, orderBound: true, remaining: 6.74, message: "raw" },
        },
      };
      expect(genericToastCopy(err)).toContain("$6.74 is left to give back");
      expect(genericToastCopy(err)).not.toContain("raw");
    },
  );
});

describe("WP11 feature-change refusals (B986): fixed sentence by code, never the server's text", () => {
  it.each([
    "FEATURE_KEY_UNKNOWN",
    "FEATURE_NOT_OVERRIDABLE",
    "EXPIRES_AT_MUST_BE_FUTURE",
    "FEATURE_REQUIRES_UNMET",
    "FEATURE_CHANGE_NOT_UNDOABLE",
  ])("%s", (code) => {
    const copy = codedToastCopy({
      response: { status: 400, data: { code, message: "developer words: row_id=42" } },
    });
    expect(copy).toEqual(expect.any(String));
    expect(copy).not.toMatch(/developer words|row_id/);
  });
});

describe("genericToastCopy: UXG B14 stops without a map position", () => {
  const body = {
    code: API_ERROR_CODES.ROUTE_STOPS_NOT_PLACED,
    count: 2,
    names: ["Acme Deli", "Acme Market"],
  };
  it("names the stops from the STRUCTURED fields, never the message or the generic sentence", () => {
    const want =
      "2 stops have no map position (Acme Deli, Acme Market). Check their addresses, then optimize again.";
    expect(codedToastCopy(err(400, body))).toBe(want);
    expect(genericToastCopy(err(400, body))).toBe(want);
    expect(genericToastCopy(err(400, body))).not.toContain(RAW);
  });
  it("an uncoded 400 is still the generic sentence", () => {
    expect(codedToastCopy(err(400))).toBeNull();
    expect(genericToastCopy(err(400))).toBe(SAVE_400);
  });
});

describe("genericToastCopy: SA-1299 P4 payment refusals (B1396, B1385)", () => {
  it.each([
    ["DRAFT", "This invoice is still a draft. Issue it first, then record the payment."],
    ["VOID", "This invoice is void, so it can't take a payment."],
    [
      "WRITTEN_OFF",
      "This invoice was written off, so it can't take a payment. To change that, take the write-off back on the invoice first.",
    ],
  ])("INVOICE_NOT_PAYABLE (%s) shows its own sentence", (reason, sentence) => {
    expect(genericToastCopy(err(400, { code: API_ERROR_CODES.INVOICE_NOT_PAYABLE, reason }))).toBe(
      sentence,
    );
  });

  // L-072: the refusal words are keyed by the shared InvoiceStatus, never a hand-typed status list.
  it("every INVOICE_NOT_PAYABLE sentence is keyed by a real InvoiceStatus", () => {
    const keys = Object.keys(INVOICE_NOT_PAYABLE_COPY);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(INVOICE_STATUS_VALUES).toContain(key);
  });

  it("INVOICE_NOT_PAYABLE with no or an unknown reason never claims a status", () => {
    const copy = genericToastCopy(err(400, { code: API_ERROR_CODES.INVOICE_NOT_PAYABLE }));
    expect(copy).toBe("This invoice can't take a payment right now.");
    expect(
      genericToastCopy(err(400, { code: API_ERROR_CODES.INVOICE_NOT_PAYABLE, reason: "PAID" })),
    ).toBe(copy);
  });

  it("DRAFT_PAYMENT_HAS_EXCESS and ADVANCE_NOT_AVAILABLE each show their own sentence, not the generic 400", () => {
    expect(genericToastCopy(err(400, { code: API_ERROR_CODES.DRAFT_PAYMENT_HAS_EXCESS }))).toBe(
      "A draft payment can't be more than the invoices it pays. Allocate the full amount, or save it as paid.",
    );
    expect(genericToastCopy(err(400, { code: API_ERROR_CODES.ADVANCE_NOT_AVAILABLE }))).toBe(
      "This advance comes from a payment that isn't confirmed yet, so it can't be applied. Once that payment is confirmed, you can apply it.",
    );
  });
});

describe("genericToastCopy: SA-1547 M1 live-payments wall", () => {
  it("LIVE_PAYMENTS_OFF maps to the test-business sentence, not the neutral 409", () => {
    const copy = genericToastCopy(err(409, { code: API_ERROR_CODES.LIVE_PAYMENTS_OFF }));
    expect(copy).toBe("This is a test business. Payments are switched off.");
    expect(copy).not.toBe(NEUTRAL_409);
  });
});

describe("genericToastCopy: SA-1547 PR-5a plan-pick refusals (SA-C)", () => {
  it.each([
    [
      400,
      API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED,
      "This plan can't be chosen here right now. Reload the page to see the plans you can pick, or contact us.",
    ],
    [
      409,
      API_ERROR_CODES.CUSTOM_FEE_PLAN_PICK_REFUSED,
      "Your account has its own price, so plan changes go through us. Contact us to change your plan.",
    ],
    [
      409,
      API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK,
      "Your plan can't be changed here yet. Contact us to change your plan.",
    ],
    [
      409,
      API_ERROR_CODES.SUBSCRIBE_YEARLY_PLAN,
      "Your plan is billed yearly, so plan changes go through us. Contact us to change your plan.",
    ],
  ])("%i %s maps to its sentence, never the server message", (status, code, sentence) => {
    const copy = genericToastCopy(err(status, { code }));
    expect(copy).toBe(sentence);
    expect(copy).not.toContain(RAW);
  });

  it("SA-1325 Q1: the 403 with reason plan_pick_off maps to its sentence, never the server message", () => {
    const copy = genericToastCopy(err(403, { reason: "plan_pick_off" }));
    expect(copy).toBe(
      "Choosing a different plan here isn't available yet. Contact us to change your plan.",
    );
    expect(copy).not.toContain(RAW);
  });
});

describe("genericToastCopy: B1415 M1b reused adjustment key", () => {
  const conflict = (reason?: string) =>
    Object.assign(new Error("Request failed"), {
      response: {
        status: 409,
        data: { code: "IDEMPOTENCY_KEY_CONFLICT", reason, message: "server text" },
      },
    });

  it("an adjustment key reused for a different adjustment says the first one was saved", () => {
    expect(genericToastCopy(conflict("ADJUSTMENT_MISMATCH"))).toBe(
      "Your earlier adjustment was saved. Check the stock before you save again.",
    );
  });

  it("another key conflict never reads as an adjustment, and the server text is never shown", () => {
    for (const reason of ["CART_MISMATCH", undefined]) {
      const copy = genericToastCopy(conflict(reason));
      expect(copy).not.toBe(
        "Your earlier adjustment was saved. Check the stock before you save again.",
      );
      expect(copy).not.toBe("server text");
    }
  });
});

describe("genericToastCopy: CHECKOUT_PAYMENT_IN_PROGRESS is unchanged (SA-1547 PR-5b)", () => {
  // the platform-admin price override raises this code too, and the backoffice pricing card shows the generic toast: the
  // plan-pick sentence is mapped only by the plan-pick surface's own mapper, never here
  it("is the neutral 409, byte for byte", () => {
    expect(genericToastCopy(err(409, { code: API_ERROR_CODES.CHECKOUT_PAYMENT_IN_PROGRESS }))).toBe(
      NEUTRAL_409,
    );
  });
});

describe("genericToastCopy: W-1477 S2b purchase-order cancel refusals", () => {
  const refusal = (message: string) =>
    Object.assign(new Error("Request failed"), { response: { status: 400, data: { message } } });
  const FALLBACK = "Couldn't cancel the purchase order. Refresh and try again.";

  it("keeps SA-C's two fixed cancel sentences word for word", () => {
    for (const s of [
      "This purchase order is already cancelled.",
      "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.",
    ])
      expect(genericToastCopy(refusal(s), FALLBACK)).toBe(s);
  });

  it("names the linked bill that blocks the cancel", () => {
    const s = "Supplier bill VB-0042 is linked to this purchase order. Void the bill first.";
    expect(genericToastCopy(refusal(s), FALLBACK)).toBe(s);
  });

  it("an unknown or injected sentence never reaches the toast; the surface fallback does", () => {
    for (const s of [
      "Supplier bill <img src=x> is linked to this purchase order. Void the bill first.",
      "some other server text",
    ])
      expect(genericToastCopy(refusal(s), FALLBACK)).toBe(FALLBACK);
  });
});

describe("genericToastCopy: B1659 C2-8 every refusal reason has its own sentence", () => {
  it.each(UPDATE_FROM_ORDER_REFUSAL_VALUES)("NOT_ALLOWED reason %s", (reason) => {
    const copy = genericToastCopy(err(409, { code: "UPDATE_FROM_ORDER_NOT_ALLOWED", reason }));
    expect(copy).toBe(UFO_REASON_COPY[reason]);
    // each reason reads differently, so none falls through to another's words
    const others = UPDATE_FROM_ORDER_REFUSAL_VALUES.filter((r) => r !== reason);
    for (const o of others) expect(UFO_REASON_COPY[o]).not.toBe(copy);
  });
});

describe("genericToastCopy: B1659 C2-8 Update from order codes", () => {
  it.each([
    [{ code: "UPDATE_FROM_ORDER_STALE" }, "This invoice or order changed. Check the lines again."],
    [
      { code: "UPDATE_FROM_ORDER_CHOICE_MISSING", keys: ["order:oi-1"] },
      "Choose for every line first, then update the invoice.",
    ],
    [
      { code: "UPDATE_FROM_ORDER_NOT_ALLOWED", reason: "PAYMENT" },
      "A payment is recorded on this invoice, so it can't be updated from the order. Open the payment, void or move it, then update the invoice again.",
    ],
    [
      { code: "UPDATE_FROM_ORDER_NOT_ALLOWED", reason: "CITED" },
      "A credit memo or return names a line on this invoice, so it can't be updated from the order.",
    ],
  ])("%j has its own sentence, never the generic 409", (data, copy) => {
    expect(genericToastCopy(err(409, data))).toBe(copy);
  });

  // R-1544 note 6: a refusal reason a newer server adds must not read as "already sent".
  it("an unknown update-from-order refusal reason reads neutrally, never as already sent", () => {
    const words = updateFromOrderCopy(
      API_ERROR_CODES.UPDATE_FROM_ORDER_NOT_ALLOWED,
      "SOME_NEW_REASON",
    );
    expect(words).toBe("This invoice can't be updated from the order right now.");
  });
});

describe("genericToastCopy: W-2427 a busy purchase order says so plainly", () => {
  const PO_BUSY =
    "Someone else is updating this purchase order. Nothing was saved. Try again in a moment.";
  const GENERIC_BUSY = "This is busy right now. Try again in a moment.";

  it("LOCK_UNAVAILABLE carrying exactly the purchase order sentence shows that sentence", () => {
    expect(genericToastCopy(err(503, { code: "LOCK_UNAVAILABLE", message: PO_BUSY }))).toBe(
      PO_BUSY,
    );
    expect(codedToastCopy(err(503, { code: "LOCK_UNAVAILABLE", message: PO_BUSY }))).toBe(PO_BUSY);
  });

  it("any other message under LOCK_UNAVAILABLE still shows the generic busy copy, never the server text", () => {
    for (const message of [
      RAW,
      "Another stock change was in progress. Nothing was saved; please retry.",
      PO_BUSY + " ",
      PO_BUSY.toLowerCase(),
    ]) {
      expect(genericToastCopy(err(503, { code: "LOCK_UNAVAILABLE", message }))).toBe(GENERIC_BUSY);
    }
  });

  it("the sentence under a different code is not shown", () => {
    expect(genericToastCopy(err(503, { code: "SOMETHING_ELSE", message: PO_BUSY }))).not.toBe(
      PO_BUSY,
    );
    expect(genericToastCopy(err(503, { message: PO_BUSY }))).not.toBe(PO_BUSY);
  });
});

describe("genericToastCopy: W-2474 the estimate re-price refusal names the real next step", () => {
  const LEAD = "This estimate was priced before estimates carried tax. ";
  const DRAFT = LEAD + "Open Edit and save it to re-price.";
  const SENT =
    LEAD + "Turn it back to a draft, then save it. This makes a new revision at today's prices.";

  it.each([
    ["a draft", DRAFT],
    ["a sent estimate", SENT],
  ])("%s shows the server's sentence for its state", (_name, message) => {
    expect(codedToastCopy(err(400, { code: "ESTIMATE_NEEDS_REPRICE", message }))).toBe(message);
  });

  it("an unknown message under the code falls back to copy that covers both states", () => {
    const copy = codedToastCopy(
      err(400, { code: "ESTIMATE_NEEDS_REPRICE", message: "something else" }),
    );
    expect(copy).toBe(
      LEAD + "Open Edit and save it to re-price; a sent estimate goes back to a draft first.",
    );
  });
});

describe("genericToastCopy: W-2474 estimate send in progress", () => {
  it("ESTIMATE_SEND_IN_PROGRESS maps to the API's fixed sentence, not the neutral 409", () => {
    expect(codedToastCopy(err(409, { code: "ESTIMATE_SEND_IN_PROGRESS" }))).toBe(
      "This estimate is already being sent. Wait a moment, then check its status.",
    );
  });
});

describe("genericToastCopy: W-3664 the invoice email went and the invoice did not follow", () => {
  it("says the email went out, never that something failed to send", () => {
    const copy = genericToastCopy(err(503, { code: "INVOICE_SENT_STATUS_PENDING" }));
    expect(copy).toMatch(/^The email went out, but .* Refresh the page/);
  });
  it("shows the server's sentence when it sent one: it names the address and the next step", () => {
    const message = "Emailed to ap@acme.test, but not issued yet. Refresh the page.";
    expect(genericToastCopy(err(503, { code: "INVOICE_SENT_STATUS_PENDING", message }))).toBe(
      message,
    );
  });
});

describe("genericToastCopy: W-3658 credit memo send in progress", () => {
  it("CREDIT_MEMO_SEND_IN_PROGRESS has its own sentence, not the neutral 409", () => {
    expect(codedToastCopy(err(409, { code: "CREDIT_MEMO_SEND_IN_PROGRESS" }))).toBe(
      "This credit memo is already being sent. Wait a moment, then check its history.",
    );
  });
});

describe("genericToastCopy: W-2474 the other estimate email refusals", () => {
  it("ESTIMATE_NOT_EMAILABLE says what the estimate cannot do and what to do", () => {
    expect(codedToastCopy(err(400, { code: "ESTIMATE_NOT_EMAILABLE" }))).toBe(
      "Only draft or sent estimates can be emailed, and this one is in another state. Refresh the page to see its status.",
    );
  });

  it("ESTIMATE_EMAIL_DATE_INVALID says nothing was emailed and what to do", () => {
    expect(codedToastCopy(err(400, { code: "ESTIMATE_EMAIL_DATE_INVALID" }))).toBe(
      "This estimate's last-saved time was missing, so nothing was emailed. Reload the page, then try again.",
    );
  });
});

describe("genericToastCopy: a refusal with no words of its own (W-2977)", () => {
  const say = (status: number) => genericToastCopy({ response: { status, data: {} } });
  it("413 says it is too big: no 'try again', it may follow a saved payment", () => {
    expect(say(413)).toBe("That's too big. Use a smaller file, or fewer lines.");
  });
  it.each([405, 415])("%i keeps the general sentence", (status) => {
    expect(say(status)).toBe(say(500));
  });
});

describe("genericToastCopy: a restricted product for a ready-made access (W-3531)", () => {
  it("shows the server's sentence, which names the product and who can add it", () => {
    const message =
      '"Acme Cola" is restricted for this customer. Ask your admin to add it to the invoice.';
    expect(genericToastCopy(err(409, { code: "ACCESS_PRODUCT_RESTRICTED", message }))).toBe(
      message,
    );
  });
});
