import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * B1659 class pin (chair Lens 07:00Z after r2-a's beta O-18, then the binding census condition): a DRAFT invoice reaches
 * SENT through ONE locked writer, `markSent`, which refuses an out-of-step order (`assertSendInStep` on the locked row),
 * plus the writers listed below. The scan covers every non-spec file in apps/api/src and every expression that can WRITE
 * the status SENT, not only `status: InvoiceStatus.SENT`: the object form, a ternary arm (delivery payment writes SENT
 * as a COMPUTED value), a returned value, `nextSentStatus(`, and the string form `status: "SENT"` in a file that writes
 * invoices. Reads (`where`, `in: [...]`, comparisons) are excluded by the shape of the pattern, not by file.
 * A new writer, in any file, fails this spec until it joins the choke point and this list, with a reason.
 */
const SRC = join(__dirname, "..");

type Hit = { file: string; line: string };

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.ts$/.test(name) && !/\.(spec|test)\.ts$/.test(name)) out.push(full);
  }
  return out;
}

const read = (rel: string): string => readFileSync(join(SRC, rel), "utf8");

/** Every line of every non-spec source file (test harness stubs skipped) that matches `pattern`. */
function hits(pattern: RegExp, onlyFiles?: (text: string) => boolean): Hit[] {
  const found: Hit[] = [];
  for (const full of sourceFiles(SRC)) {
    const file = relative(SRC, full).split("\\").join("/");
    if (file.includes("/testing/")) continue;
    const text = readFileSync(full, "utf8");
    if (onlyFiles && !onlyFiles(text)) continue;
    for (const line of text.split("\n"))
      if (pattern.test(line)) found.push({ file, line: line.trim() });
  }
  return found;
}

const SENT_PATTERNS: Record<string, { pattern: RegExp; onlyFiles?: (text: string) => boolean }> = {
  objectForm: { pattern: /status:\s*InvoiceStatus\.SENT\b/ },
  ternaryArm: { pattern: /[?:]\s*InvoiceStatus\.SENT\b/ },
  returned: { pattern: /\breturn\s+InvoiceStatus\.SENT\b/ },
  helperCall: { pattern: /(?<!function )\bnextSentStatus\(/ },
  // The string form counts only where invoices are written (receipts, emails, estimates and purchase orders have a SENT too).
  stringForm: {
    pattern: /status:\s*["']SENT["']/,
    onlyFiles: (text) => /\binvoice\.(update|updateMany|create|createMany|upsert)\(/.test(text),
  },
};

const filesOf = (name: string): string[] =>
  [
    ...new Set(hits(SENT_PATTERNS[name].pattern, SENT_PATTERNS[name].onlyFiles).map((h) => h.file)),
  ].sort();

/** Every writer, by FILE, with the reason it may write SENT. */
const SENT_WRITERS: Record<string, string> = {
  "invoices/invoices.service.ts":
    "markSent (the choke point: assertSendInStep on the locked row) and the deposit-at-order flip (isOrderInStep, stays DRAFT when out of step)",
  "invoices/invoice-send-guard.ts":
    "nextSentStatus itself: markSent's helper (DRAFT to SENT, an issued status is kept)",
  "invoices/invoice-status.ts":
    "statusFromPayments derives a status from payments for an already ISSUED invoice; a DRAFT is returned unchanged",
  "import/invoice-import-preconditions.ts":
    "resolveImportStatus names the status an imported invoice is written with (SENT for an open one); the writes stay in import.service.ts: (a) order-less historical creates, allowed (the create carries no orderId, pinned below); (b) the one status-sync branch (`data: { ...next, dueDate }`) asks the judge before it writes (F-7, THROW as a row refusal). The judge gets the file's `status`, the write takes `next.status`: they differ only when the file says PAID or PARTIAL, never DRAFT, so the judge is never skipped",
  "invoices/nsf-fee-invoice.ts":
    "W-1903: a returned-check fee on a written-off invoice is issued raw as its own SENT invoice in the bounce transaction (a bank fact, like the deposit flip): no send(), no notice, no email, no credit sweep",
  "invoices/paid-back-goods.ts":
    "W-3415: goods added to an issued invoice that bills paid-out credit go on their own order-less SENT invoice, in the edit's transaction: no notice, no email (the invoice they were added to was already out)",
  "invoices/delivery-payment-writer.ts":
    "driver cash at delivery (path 4): money in hand is never refused, so it RECORDS an out-of-step issue (F-5, `recordIssuedOutOfStep`)",
};

describe("B1659: every writer of the status SENT is behind the send choke point or listed with a reason", () => {
  it("the census: all five expression forms, across apps/api/src, hit exactly the listed writer files", () => {
    const all = [
      ...new Set(
        Object.values(SENT_PATTERNS).flatMap((p) =>
          hits(p.pattern, p.onlyFiles).map((h) => h.file),
        ),
      ),
    ].sort();
    expect(all).toEqual(Object.keys(SENT_WRITERS).sort());
  });

  it("positive controls: the scan sees markSent, the deposit flip and the delivery-payment writer (a refactor that hides one fails here)", () => {
    expect(filesOf("helperCall")).toContain("invoices/invoices.service.ts"); // markSent: nextSentStatus(locked.status)
    expect(filesOf("objectForm")).toContain("invoices/invoices.service.ts"); // the deposit flip
    expect(filesOf("ternaryArm")).toContain("invoices/delivery-payment-writer.ts"); // wasDraft ? SENT : status
    expect(hits(/wasDraft\s*\?\s*InvoiceStatus\.SENT/).map((h) => h.file)).toEqual([
      "invoices/delivery-payment-writer.ts",
    ]);
  });

  it("`nextSentStatus(` is called in exactly one place, markSent; `status: InvoiceStatus.SENT` is written only by the deposit flip", () => {
    expect(filesOf("helperCall")).toEqual(["invoices/invoices.service.ts"]);
    expect(hits(SENT_PATTERNS.objectForm.pattern).map((h) => h.file)).toEqual([
      "invoices/invoices.service.ts",
      "invoices/nsf-fee-invoice.ts", // W-1903: the returned-check fee invoice is born SENT in the bounce transaction
    ]);
  });

  it("markSent and readSendSnapshot refuse an out-of-step DRAFT on the locked row; the deposit flip asks the same judge", () => {
    const svc = read("invoices/invoices.service.ts");
    expect(svc).toMatch(
      /sendRefusal\(locked\.status, emailSent\);[\s\S]{0,160}assertSendInStep\(tx, locked, emailSent, this\.featureConfig\)/,
    );
    expect(svc).toMatch(/isOrderInStep\(this\.prisma\.forTenant\(\), tenantId, order.id\)/);
    expect(read("invoices/invoice-send-snapshot.ts")).toMatch(
      /sendRefusal\(locked\.status\);[\s\S]{0,160}assertSendInStep\(tx, locked, false, featureConfig\)/,
    );
  });

  it("F-6 no exceptions left: every SENT writer calls the judge (THROW or RECORD), and the scan still sees each one", () => {
    const importSrc = read("import/import.service.ts");
    expect(importSrc.match(/data: \{ \.\.\.next, dueDate \}/g) ?? []).toHaveLength(1); // positive control: the one branch is in view
    expect(importSrc.match(/importSyncOutOfStep\(tx, locked, status\)/g) ?? []).toHaveLength(1); // it judges before it writes
    expect(read("invoices/delivery-payment-writer.ts")).toMatch(
      /if \(wasDraft\) \{[\s\S]{0,400}recordIssuedOutOfStep\(tx, /,
    ); // path 4 records, once per DRAFT it finalizes
    expect(read("invoices/invoices.service.ts")).toMatch(
      /isOrderInStep\(this\.prisma\.forTenant\(\), /,
    );
  });

  it("F-1 one helper: `assertInvoicesInStep` is exported once, and the settle's old name is gone from apps/api/src", () => {
    expect(hits(/\bassertOrderInvoicesInStep\b/)).toEqual([]);
    expect(hits(/export (async )?function assertInvoicesInStep\b/).map((h) => h.file)).toEqual([
      "invoices/invoice-order-match.ts",
    ]);
  });

  it("the import's invoice rows carry no orderId (they are order-less historical documents)", () => {
    const text = read("import/import.service.ts");
    const start = text.indexOf("tx.invoice.create({");
    expect(start).toBeGreaterThan(-1);
    const block = text.slice(start, text.indexOf("items: { create: itemsData }", start));
    expect(block).toContain("status,");
    expect(block).not.toMatch(/orderId/);
  });
});
