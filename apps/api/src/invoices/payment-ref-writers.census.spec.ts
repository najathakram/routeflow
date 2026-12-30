import * as fs from "fs";
import * as path from "path";

/**
 * Row 498 / lead ruling 3 and 4: EVERY InvoicePayment writer is on this list, and each is either behind the ONE
 * reference predicate (payment-ref-dedupe.ts) or carries a written reason it has no customer-typed reference.
 * A new `invoicePayment.create` / `createMany` / `upsert` (or a nested `payments: { create`) anywhere in
 * apps/api/src that is not listed here FAILS the build: add it to the list, route it through the predicate, or
 * state why it cannot carry a reference. Also pins the lock order: the payment-ref lock is the INNERMOST of the
 * customer-keyed locks (the customer merge lock, when a path holds it, is taken first).
 */
const SRC = path.resolve(__dirname, "..");

/** A path relative to SRC with "/" separators, so the census keys match on Windows as well as on Linux CI. */
function toPosixRel(rel: string, sep: string = path.sep): string {
  return rel.split(sep).join("/");
}
const rel = (f: string) => toPosixRel(path.relative(SRC, f));

describe("census paths are separator-neutral", () => {
  it("a Windows-style relative path reads as the posix key", () => {
    expect(toPosixRel("bookkeeping\\bookkeeping.service.ts", "\\")).toBe(
      "bookkeeping/bookkeeping.service.ts",
    );
  });
  it("a posix relative path is unchanged", () => {
    expect(toPosixRel("invoices/payment-ref-dedupe.ts", "/")).toBe(
      "invoices/payment-ref-dedupe.ts",
    );
  });
});

type Kind = "GUARDED" | "NO_REFERENCE" | "SYSTEM_METHOD" | "IMPORT";
/**
 * Row 2299 / SA-858 ruling 4: the SECOND axis of the same table, one capacity kind per create site (in file order).
 * CAPACITY: checked with capacityRefusal / remainingCapacity (@routeflow/pricing) on the non-VOID basis. CAPTURED: money
 * already taken outside RouteFlow, never refused (SA-837b). SPILL: caps on the CONFIRMED balance and books the excess as
 * an advance. IMPORT: reproduces the source system's ledger, no check by design. CONFIRMED: sizes on the CONFIRMED
 * balance, decided (owner 7b = A, SA-910 Part 2, W-769): real money is judged on confirmed money, and the unconfirmed
 * rows it displaces are flagged (flagUnconfirmedOverReserved), never used to turn the money away.
 */
type CapacityKind = "CAPACITY" | "CAPTURED" | "SPILL" | "IMPORT" | "CONFIRMED";
const WRITERS: Record<
  string,
  { creates: number; kind: Kind; why: string; capacity: Array<{ kind: CapacityKind; why: string }> }
> = {
  // hygiene C1b: writeInvoicePayment's create moved to invoice-payments.ts (InvoicesService keeps the keyedPayment
  // wrapper and delegates); the delivery create is delivery-payment-writer.ts (W-1503 A4), listed below.
  "invoices/invoice-payments.ts": {
    creates: 1,
    kind: "GUARDED",
    why: "writeInvoicePayment runs behind keyedPayment (payment-idempotency.ts), which composes the predicate. The delivery cash writer moved to delivery-payment-writer.ts (W-1503 A4).",
    capacity: [
      {
        kind: "CAPACITY",
        why: "recordPayment: capacityRefusal on every capacity-consuming status (2299).",
      },
    ],
  },
  "invoices/delivery-payment-writer.ts": {
    creates: 1,
    kind: "NO_REFERENCE",
    why: "recordDeliveryPayment (moved from InvoicesService.recordDeliveryPaymentInTx, W-1503 A4): a driver's at-door cash, it carries no reference.",
    capacity: [
      {
        kind: "SPILL",
        why: "recordDeliveryPayment plans on the CONFIRMED balance (planAllocation); excess to the advance (follow-up row).",
      },
    ],
  },
  "invoices/standalone-payment-writer.ts": {
    creates: 1,
    kind: "GUARDED",
    why: "writeStandalonePayment runs behind keyedPayment (InvoicesService.recordStandalonePayment), which composes the predicate.",
    capacity: [
      {
        kind: "CONFIRMED",
        why: "writeStandalonePayment: the office path keeps [L-O2] (no capacity refusal; Σ allocations <= payment) and the captured path (capturedExternally) is CAPTURED, confirmed-basis and never refused (SA-858 amended). Confirmed-basis by owner 7b = A (W-769).",
      },
    ],
  },
  "bookkeeping/bookkeeping.service.ts": {
    creates: 1,
    kind: "GUARDED",
    why: "BookkeepingService.recordPayment (POST /bookkeeping/transactions/:id/payments) calls the same predicate and lock.",
    capacity: [
      {
        kind: "CONFIRMED",
        why: "writeLedgerPayment sizes on CONFIRMED money (REG-B11, T-B11s); confirmed-basis by owner 7b = A (W-769).",
      },
    ],
  },
  "credit-notes/credit-notes.service.ts": {
    creates: 1,
    kind: "SYSTEM_METHOD",
    why: "method CREDIT_NOTE, server-generated reference: not a customer-typed payment reference.",
    capacity: [{ kind: "CAPACITY", why: "applyCreditInTx: remainingCapacity." }],
  },
  "invoices/own-credit.ts": {
    creates: 1,
    kind: "SYSTEM_METHOD",
    why: "W-2591: a raised invoice uses its own cut's credit; ADVANCE with a server AP- reference, as the staff apply writes.",
    capacity: [
      { kind: "CAPACITY", why: "min(the rise, remainingCapacity), under the invoice lock." },
    ],
  },
  "returns/cash-on-older-invoice.ts": {
    creates: 1,
    kind: "SYSTEM_METHOD",
    why: "W-3361: the older invoice pays the one that bills paid-out credit; ADVANCE with a server AP- reference, as the staff apply writes.",
    capacity: [
      {
        kind: "CAPACITY",
        why: "the shares add up to the invoice written in the same transaction.",
      },
    ],
  },
  "customers/customers.service.ts": {
    creates: 1,
    kind: "SYSTEM_METHOD",
    why: "method ADVANCE (applies an advance balance), server-generated AP-<id> reference.",
    capacity: [{ kind: "CAPACITY", why: "applyAdvancePaymentToInvoiceLocked: remainingCapacity." }],
  },
  "import/import.service.ts": {
    creates: 3,
    kind: "IMPORT",
    why: "bulk import, already idempotent on the source system's own payment id (zohoId / reference per invoice).",
    capacity: [
      { kind: "IMPORT", why: "historical payment: paid = total - imported balanceDue." },
      { kind: "IMPORT", why: "historical payment rows of an imported invoice." },
      { kind: "IMPORT", why: "replaces an import placeholder row." },
    ],
  },
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "testing") walk(p, out); // fixtures, not writers
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts") && !e.name.includes(".fake-"))
      out.push(p);
  }
  return out;
}
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
// W-1503 K2a: every create goes through the one door `createPaymentRowInTx` (payment-row-writer.ts), so a writer is a file
// that CALLS the door (its own declaration and the door file itself are not writers; the door's create is pinned by its spec).
const WRITE_RE =
  /invoicePayment\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\b|payments:\s*\{\s*create|(?<!function )\bcreatePaymentRowInTx\s*\(/g;
const DOOR_FILE = "invoices/payment-row-writer.ts";

describe("row 498: the InvoicePayment writer census", () => {
  const found = new Map<string, number>();
  for (const f of walk(SRC)) {
    if (rel(f) === DOOR_FILE) continue;
    const n = (fs.readFileSync(f, "utf8").match(WRITE_RE) ?? []).length;
    if (n) found.set(rel(f), n);
  }

  it("lists every InvoicePayment writer in apps/api/src, with its count (a new writer fails here)", () => {
    const actual = Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)));
    const expected = Object.fromEntries(
      Object.entries(WRITERS)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, v.creates]),
    );
    expect(actual).toEqual(expected);
  });

  it("W-1503 K2a: the door's own create is pinned by name (exactly one, in createPaymentRowInTx); its callers are the sites above", () => {
    const door = fs.readFileSync(path.join(SRC, "invoices/payment-row-writer.ts"), "utf8");
    expect(door.match(/invoicePayment\s*\.\s*create\b/g)).toHaveLength(1);
    expect(door.slice(door.indexOf("export async function createPaymentRowInTx("))).toMatch(
      /invoicePayment\s*\.\s*create\b/,
    );
  });

  it("row 2299 (R7): every create site carries a capacity kind (a new site fails until classified on both axes)", () => {
    for (const [file, w] of Object.entries(WRITERS))
      expect({ file, kinds: w.capacity.length }).toEqual({ file, kinds: w.creates });
  });

  it("row 2299 (SA-867 condition 2): the capacityRefusal callers are count-pinned (a new caller fails until classified)", () => {
    const callers: Record<string, number> = {};
    for (const file of walk(SRC)) {
      const n = (fs.readFileSync(file, "utf8").match(/capacityRefusal\(/g) ?? []).length;
      if (n) callers[rel(file)] = n;
    }
    // W-769: the ONE api call site is invoices/confirmed-basis.ts; every writer reaches it through assertPaymentFits
    expect(callers).toEqual({ "invoices/confirmed-basis.ts": 1 });
  });

  it("row 2299: every CONFIRMED site names its ruling (W-769, owner 7b = A)", () => {
    for (const w of Object.values(WRITERS))
      for (const c of w.capacity)
        if (c.kind === "CONFIRMED") expect(c.why).toContain("owner 7b = A (W-769)");
  });

  it("row 2299 (W-769): recordPayment takes CONFIRMED_BASIS through the ONE helper; bookkeeping only flags", () => {
    const inv = read("invoices/invoices.service.ts");
    expect(inv).not.toMatch(/capacityRefusal\(/);
    // hygiene C1b: moved to invoice-payments.ts (writeInvoicePayment's assertPaymentFits call moved with its body)
    const pay = read("invoices/invoice-payments.ts");
    expect(pay).not.toMatch(/capacityRefusal\(/);
    expect(pay).toMatch(/assertPaymentFits\(\{[^}]*realMoney: "CONFIRMED_BASIS/);
    expect(read("invoices/confirmed-basis.ts")).toMatch(/overpay: p\.status === "PAID"/);
    expect(read("bookkeeping/bookkeeping.service.ts")).not.toMatch(/capacityRefusal\(/);
  });

  it("every GUARDED writer file reaches the ONE predicate module", () => {
    expect(read("invoices/payment-idempotency.ts")).toContain('from "./payment-ref-dedupe"');
    expect(read("invoices/payment-idempotency.ts")).toContain("createPaymentRefGuard");
    expect(read("invoices/invoices.service.ts")).toMatch(
      /keyedPayment\(this\.prisma, invoicePaymentKey/,
    );
    expect(read("invoices/invoices.service.ts")).toMatch(
      /keyedPayment\(this\.prisma, standalonePaymentKey/,
    );
    const book = read("bookkeeping/bookkeeping.service.ts");
    expect(book).toContain("payment-ref-dedupe");
    expect(book).toContain("createPaymentRefGuard");
    expect(book).toContain("withPaymentRefLock");
  });

  it("the predicate and the lock are defined in exactly one file", () => {
    const definers = [...walk(SRC)]
      .filter((f) =>
        /export (?:async )?function (?:createPaymentRefGuard|withPaymentRefLock)\b/.test(
          fs.readFileSync(f, "utf8"),
        ),
      )
      .map((f) => rel(f));
    expect(definers).toEqual(["invoices/payment-ref-dedupe.ts"]);
  });

  it("LOCK ORDER: only payment-ref-dedupe.ts opens the payment-ref family; no file that takes it also takes the customer merge lock", () => {
    const takers = walk(SRC).filter((f) =>
      /family:\s*"payment-ref"/.test(fs.readFileSync(f, "utf8")),
    );
    expect(takers.map((f) => rel(f))).toEqual(["invoices/payment-ref-dedupe.ts"]);
    // the definition itself is not a call site
    const callers = walk(SRC).filter(
      (f) =>
        rel(f) !== "invoices/payment-ref-dedupe.ts" &&
        /withPaymentRefLock\(/.test(fs.readFileSync(f, "utf8")),
    );
    expect(callers.map((f) => rel(f)).sort()).toEqual([
      "bookkeeping/bookkeeping.service.ts",
      "invoices/payment-edit-ref.ts",
      "invoices/payment-idempotency.ts",
    ]);
    // M2: the files whose inTx / claim hooks run UNDER the lock are scanned too (they must never take the merge lock).
    const hookFiles = [
      "invoices/invoices.service.ts",
      "invoices/invoice-payments.ts", // hygiene C1b: moved to invoice-payments.ts (the write bodies the hooks run)
      "invoices/standalone-payment-writer.ts",
      "payment-requests/payment-requests.service.ts",
    ].map((rel) => path.join(SRC, rel));
    for (const f of [...takers, ...callers, ...hookFiles]) {
      const text = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect({ file: rel(f), takesMergeLock: /"order-merge"/.test(text) }).toEqual({
        file: rel(f),
        takesMergeLock: false,
      });
    }
  });
});

/**
 * Row 752 / SA-843 ruling 7 (OP-7): every EDIT of an InvoicePayment row is listed with a kind per site. Only
 * updatePayment can change the method, reference or amount of a typed-reference row or move a row INTO the dedupe
 * set, and it runs the ONE predicate (GUARDED). A new `invoicePayment.update` / `updateMany` anywhere in
 * apps/api/src that is not listed here FAILS the build: add it with its kind, or route it through the guard.
 */
type EditKind = "GUARDED" | "SYSTEM_METHOD" | "TO_VOID" | "NO_KEY_FIELD" | "WRITER";
const EDITS: Record<string, Array<{ kind: EditKind; why: string }>> = {
  // hygiene C1b: moved to invoice-payments.ts (updatePayment + setCheckStatus; 0 edits left in invoices.service.ts)
  // W-1900: updatePayment's write moved behind the row-edit writer; its guard (withPaymentEditRef) stays in invoice-payments.ts
  "invoices/payment-row-writer.ts": [
    {
      kind: "WRITER",
      why: "writeRowInTx, the one row-edit writer: updatePayment (GUARDED by withPaymentEditRef before it) and the order cut (amount down only, never a new dedupe identity).",
    },
  ],
  "invoices/invoice-payments.ts": [
    { kind: "NO_KEY_FIELD", why: "setCheckStatus: check lifecycle dates and status only." },
    { kind: "TO_VOID", why: "a bounced check's payment moves OUT of the set (to VOID)." },
  ],
  "credit-notes/credit-notes.service.ts": [
    {
      kind: "SYSTEM_METHOD",
      why: "releaseOrShrinkPaymentInTx shrinks a CREDIT_NOTE or ADVANCE row (system method, system reference), both restore paths (W-1503 K3).",
    },
  ],
  "invoices/payment-void-tx.ts": [
    { kind: "TO_VOID", why: "voidPayment: moves the row OUT of the set." },
  ],
  "payment-review/payment-review-writer.ts": [
    {
      kind: "NO_KEY_FIELD",
      why: "W-1491 P2 flag and clear flag: disputedAt, disputedById and disputeReason only (no amount, reference or allocation).",
    },
  ],
  "invoices/payment-image.ts": [
    { kind: "NO_KEY_FIELD", why: "attach a receipt image to the group (image fields only)." },
    { kind: "NO_KEY_FIELD", why: "attach a receipt image to one row (image fields only)." },
    { kind: "NO_KEY_FIELD", why: "clear the group's receipt image (image fields only)." },
    { kind: "NO_KEY_FIELD", why: "clear one row's receipt image (image fields only)." },
  ],
};
const EDIT_RE = /invoicePayment\s*\.\s*update(?:Many)?\(/g;

describe("row 752: the InvoicePayment EDIT census (SA-843)", () => {
  it("lists every InvoicePayment edit in apps/api/src, with a kind per site (a new edit writer fails here)", () => {
    const actual: Record<string, number> = {};
    for (const f of walk(SRC)) {
      const n = (fs.readFileSync(f, "utf8").match(EDIT_RE) ?? []).length;
      if (n) actual[rel(f)] = n;
    }
    const expected = Object.fromEntries(Object.entries(EDITS).map(([k, v]) => [k, v.length]));
    expect(Object.fromEntries(Object.entries(actual).sort())).toEqual(
      Object.fromEntries(Object.entries(expected).sort()),
    );
  });

  it("W-1900: the WRITER doors equal the caller pin (two exported doors, one update)", () => {
    const door = read("invoices/payment-row-writer.ts");
    expect(
      [
        ...door.matchAll(
          /export (?:async )?function (editPaymentRowInTx|lowerPaymentAmountInTx)\b/g,
        ),
      ]
        .map((m) => m[1])
        .sort(),
    ).toEqual(["editPaymentRowInTx", "lowerPaymentAmountInTx"]);
    expect(door.match(/invoicePayment\s*\.\s*update\(/g)).toHaveLength(1);
  });

  it("the GUARDED edit reaches the ONE predicate and its lock", () => {
    const edit = read("invoices/payment-edit-ref.ts");
    expect(edit).toContain('from "./payment-ref-dedupe"');
    expect(edit).toContain("createPaymentRefGuard");
    expect(edit).toContain("withPaymentRefLock");
    // hygiene C1b: moved to invoice-payments.ts (updatePayment's body)
    expect(read("invoices/invoice-payments.ts")).toMatch(/withPaymentEditRef\(/);
  });
});

/**
 * SA-837b item 2 / gate G4: the AdvancePayment writers get the same census. A new `advancePayment.create`
 * anywhere in apps/api/src that is not listed here FAILS the build.
 */
const ADVANCE_WRITERS: Record<string, { creates: number; why: string }> = {
  "customers/advance-balance-write.ts": {
    creates: 1,
    why: "W-1504 PR-3a: createAdvanceInTx, the one create door (it writes the customer-credit.created row); the three below call it.",
  },
  "customers/customers.service.ts": {
    creates: 1,
    why: "GUARDED: createAdvancePayment (POST /customers/:id/advance-payments) runs behind keyedPayment with and without a key (the ADVANCE_PAYMENT scope is no longer skipped), so it repeats neither an advance nor an invoice payment.",
  },
  "invoices/delivery-payment-writer.ts": {
    creates: 1,
    why: "recordDeliveryPayment's at-door over-collection (a driver's cash: no customer-typed reference, a server RUN:/STOP: reference; W-1503 A4 moved it from invoices.service.ts and links it to the stop's first row).",
  },
  "invoices/standalone-payment-writer.ts": {
    creates: 1,
    why: "GUARDED VIA PARENT: the standalone payment's excess advance (writeStandalonePayment, behind keyedPayment: its group check counts the advance).",
  },
  "invoices/excess-to-credit.ts": {
    creates: 1,
    why: "W-1900: an order cut's excess of a PAID row, kept as one sourced advance (moveInvoiceExcessToCreditInTx, through the one create door; the row keeps its own reference).",
  },
  "returns/cash-on-older-invoice.ts": {
    creates: 1,
    why: "W-3361: a part of the older invoice's PAID row, kept as one sourced advance and used at once; the undo's claim of the return stops a second run.",
  },
  "legacy-import/post/opening-poster.ts": {
    creates: 1,
    why: "IF-3c PR 24a: an opening credit through the one create door; it carries no reference and a replay is blocked by the marker's unique index and the live plan (a marker that exists is never written again).",
  },
};
// a direct create, or (W-1504 PR-3a) a call of the one create door, never its own declaration
const ADVANCE_RE =
  /advancePayment\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\b|(?<!function )\bcreateAdvanceInTx\s*\(/g;

describe("SA-837b: the AdvancePayment writer census", () => {
  it("lists every AdvancePayment writer in apps/api/src, with its count (a new writer fails here)", () => {
    const actual: Record<string, number> = {};
    for (const f of walk(SRC)) {
      const n = (fs.readFileSync(f, "utf8").match(ADVANCE_RE) ?? []).length;
      if (n) actual[rel(f)] = n;
    }
    const expected = Object.fromEntries(
      Object.entries(ADVANCE_WRITERS).map(([k, v]) => [k, v.creates]),
    );
    expect(Object.fromEntries(Object.entries(actual).sort())).toEqual(
      Object.fromEntries(Object.entries(expected).sort()),
    );
  });

  it("the advance writer reaches the guard: keyedPayment no longer skips ADVANCE_PAYMENT", () => {
    expect(read("invoices/payment-idempotency.ts")).not.toMatch(
      /scope === "ADVANCE_PAYMENT"\) return write/,
    );
    expect(read("customers/customers.service.ts")).toMatch(
      /keyedPayment\(this\.prisma, advancePaymentKey/,
    );
  });
});

/**
 * W-769 (owner 7b = A, SA-910 Part 2 as SA-922 corrects it): the confirmed-basis axis. Every real-money (PAID) writer —
 * recordPayment (invoice page, till, hand-over), the office standalone (and the buyer approval / captured settle through it),
 * delivery cash, bookkeeping, and updatePayment's confirm — reaches ONE per-writer helper, invoices/confirmed-basis.ts, which
 * applies the CONFIRMED_BASIS policy and writes the over-reserved audit row from the ONE pricing predicate. Stored value
 * (credit notes, advances) stays on capacity (SA-922 answer 3). Master: the helper does not exist (the RED).
 */
describe("W-769: the confirmed-basis axis (S1/S2)", () => {
  const exists = (f: string) => fs.existsSync(path.join(SRC, f));

  it("S1 the ONE per-writer helper exists, uses the pricing predicate, and writes the over-reserved audit row", () => {
    expect(exists("invoices/confirmed-basis.ts")).toBe(true);
    const helper = read("invoices/confirmed-basis.ts");
    expect(helper).toMatch(/unconfirmedNoLongerFitting\(/);
    expect(helper).toContain("PAYMENT_UNCONFIRMED_OVER_RESERVED");
  });

  it("S1 every real-money writer file reaches it; the stored-value appliers do not (they stay on capacity)", () => {
    for (const f of [
      "invoices/invoice-find-one.ts", // W-1898: the service reached it only through findOne (withNoLongerFits on the payment rows), moved verbatim
      "invoices/invoice-payments.ts", // hygiene C1b: moved to invoice-payments.ts (recordPayment / updatePayment bodies)
      "invoices/standalone-payment-writer.ts",
      "invoices/delivery-payment-writer.ts",
      "bookkeeping/bookkeeping.service.ts",
    ])
      expect({
        f,
        reaches:
          read(f).includes("./confirmed-basis") || read(f).includes("../invoices/confirmed-basis"),
      }).toEqual({
        f,
        reaches: true,
      });
    for (const f of ["credit-notes/credit-notes.service.ts", "customers/customers.service.ts"])
      expect({ f, confirmed: /CONFIRMED_BASIS/.test(read(f)) }).toEqual({ f, confirmed: false });
  });

  it("S2 nothing outside the helper computes 'no longer fits' (one predicate, one caller file)", () => {
    const callers = walk(SRC)
      .filter((f) => /unconfirmedNoLongerFitting\(/.test(fs.readFileSync(f, "utf8")))
      .map((f) => rel(f));
    expect(callers).toEqual(["invoices/confirmed-basis.ts"]);
  });
});
