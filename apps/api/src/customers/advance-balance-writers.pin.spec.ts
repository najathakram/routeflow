/**
 * W-1556 (SA-1552) - the inventory of every writer of `AdvancePayment.balance` after the advance is created.
 *
 * One module writes the column: `customers/advance-balance-write.ts` (a conditional debit, a not-reversed credit, and
 * the W-1554 reversal). Every other file goes through it, so a reversed (`:REVERSED`) advance can never take a debit
 * or get money back, and the balance can never go below zero. This spec fails when:
 *   - a Prisma `advancePayment.update / updateMany / upsert` outside that module sets `balance` in its DATA;
 *   - raw SQL outside that module writes the `"AdvancePayment"` table;
 *   - a call of the module's writers appears or disappears anywhere (the classified list below).
 * Creating an advance (`create`, `createMany`) sets its opening balance and is not a writer here.
 *
 * Comments are blanked, every detector has a self-test, and an empty scan fails.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { KEPT_CREDIT_SPEND_SITES } from "../invoices/kept-credit-undo";
import {
  API_SRC_ROOT,
  codeOnly,
  collectSourceFiles,
  findCalls,
  resolveLiteral,
  scanSource,
  type CallSite,
} from "../testing/source-scan";

const HELPER = "customers/advance-balance-write.ts";
const PRISMA_WRITE = /\badvancePayment\s*\.\s*(update|updateMany|upsert)\s*\(/;
const HELPER_CALL =
  /\b(debitAdvanceBalanceInTx|creditAdvanceBalanceInTx|reverseAdvanceBalanceInTx)\s*\(/;
const RAW_ADVANCE_WRITE = /\b(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+"AdvancePayment"/i;

/** True when the call's DATA (never its `where`) sets `balance`. */
export function setsBalance(site: Pick<CallSite, "args" | "scope">): boolean {
  const literal = resolveLiteral(site).replace(/\bwhere\s*:\s*\{[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, " ");
  return /(?:^|[\s{,])balance\s*(?::|,|\}|$)/.test(literal);
}

/** Every file (relative to `src`) whose code (comments blanked) writes the AdvancePayment table in raw SQL. */
function rawWriters(root: string = API_SRC_ROOT): string[] {
  return collectSourceFiles(root)
    .filter((f) => RAW_ADVANCE_WRITE.test(codeOnly(fs.readFileSync(f, "utf8"))))
    .map((f) => path.relative(root, f).split(path.sep).join("/"));
}

/** The exact (file#function) callers of the one writer, with how many calls each makes. */
export const ADVANCE_BALANCE_WRITERS: readonly { id: string; calls: number; reason: string }[] = [
  {
    id: "customers/customers.service.ts#applyAdvancePaymentToInvoiceLocked",
    calls: 1,
    reason:
      "the apply: debit, refused (409 ADVANCE_BALANCE_CHANGED) when reversed or drawn below the amount",
  },
  {
    id: "invoices/kept-credit-undo.ts#undoKeptCreditInTx",
    calls: 1,
    reason:
      "W-1473 C3 + W-1899: a bounced check, or a staff void of money that never arrived, freezes the credit kept from the receipt (reverse to 0, :REVERSED), refused (409 ADVANCE_BALANCE_CHANGED) when it changed. W-1649: also the bounce of a sourceless CHECK advance, the ONLY reverser of one (with the run reversal, RUN: refs only): isFrozenByBouncedCheck derives 'bounced' from that, so a future reverser of a sourceless non-RUN advance must add a real marker column in its PR",
  },
  {
    id: "invoices/payment-void-tx.ts#voidPaymentInTx",
    calls: 1,
    reason:
      "voiding an ADVANCE application returns it, refused (409 ADVANCE_REVERSED) on a reversed advance",
  },
  {
    id: "invoices/invoice-void-tx.ts#releaseWalletApplicationsInTx", // W-1504 PR-2: moved from invoices.service.ts
    calls: 1,
    reason: "an invoice void releases its ADVANCE applications, refused on a reversed advance",
  },
  {
    id: "invoices/invoices.service.ts#reverseRunAdvancesInTx",
    calls: 1,
    reason: "W-1554: the run reversal, conditional on the balance and reference it read",
  },
  {
    id: "invoices/own-credit.ts#drawCreditsInTx",
    calls: 1,
    reason:
      "W-2591: a raised invoice uses the credit its own cut made, and the Send after the Unvoid of a voided sale (W-3626 1b) the credit the void took off; refused (409 ADVANCE_BALANCE_CHANGED) when it was spent meanwhile",
  },
  {
    id: "returns/cash-on-older-invoice.ts#payFromOlderInvoiceInTx",
    calls: 1,
    reason:
      "W-3361: pays the invoice for paid-out credit with the advance the same transaction just made",
  },
  {
    id: "refunds/refund-writer.ts#payOutInTx",
    calls: 1,
    reason:
      "SA-1552 PR1: a credit payout, refused (409 ADVANCE_BALANCE_CHANGED) when the balance fell below it",
  },
  {
    id: "credit-notes/credit-notes.service.ts#restoreAdvanceFromPaymentInTx",
    calls: 1,
    reason: "B315 shrink pass: capped LEAST(amount, balance + x), refused on a reversed advance",
  },
];

const siteId = (s: Pick<CallSite, "file" | "fn">) => `${s.file}#${s.fn}`;

describe("W-1556 - every writer of AdvancePayment.balance goes through advance-balance-write.ts", () => {
  it("the scans see the advance writes and the helper calls (an empty scan must not report green)", () => {
    expect(scanSource(PRISMA_WRITE).length).toBeGreaterThanOrEqual(3);
    expect(scanSource(HELPER_CALL).filter((s) => s.file !== HELPER).length).toBeGreaterThanOrEqual(
      5, // W-1503 H-3: deletePayment returns an advance through voidPaymentInTx now
    );
    expect(rawWriters()).toContain(HELPER);
  });

  it("the balance detector flags a data write and ignores a where, a notes write and a comment", () => {
    // methods at two spaces, as the scanner's METHOD pattern reads a class body
    const planted = [
      "class P {",
      "  async writes(tx: any) {",
      "    await tx.advancePayment.update({ where: { id }, data: { balance: { increment: 5 } } });",
      "  }",
      "  async harmless(tx: any) {",
      "    await tx.advancePayment.updateMany({ where: { id, balance: read.balance }, data: { notes } });",
      "    await tx.advancePayment.update({ where: { id }, data: { customerId: to } });",
      "    // await tx.advancePayment.update({ where: { id }, data: { balance: 0 } });",
      "  }",
      "}",
    ].join("\n");
    const sites = findCalls("planted.ts", planted, PRISMA_WRITE).filter(setsBalance);
    expect(sites.map((s) => s.fn)).toEqual(["writes"]);
  });

  it("the raw-SQL detector flags an UPDATE of the table and ignores a comment and a SELECT", () => {
    const write = 'await tx.$executeRaw`UPDATE "AdvancePayment" SET balance = 0 WHERE id = ${id}`;';
    const read = 'await tx.$queryRaw`SELECT id FROM "AdvancePayment" WHERE id = ${id} FOR UPDATE`;';
    const comment = '// UPDATE "AdvancePayment" SET balance = 0';
    expect(RAW_ADVANCE_WRITE.test(codeOnly(write))).toBe(true);
    expect(RAW_ADVANCE_WRITE.test(codeOnly(read))).toBe(false);
    expect(RAW_ADVANCE_WRITE.test(codeOnly(comment))).toBe(false);
  });

  it("no Prisma write outside the helper sets the balance", () => {
    const outside = scanSource(PRISMA_WRITE)
      .filter((s) => s.file !== HELPER)
      .filter(setsBalance)
      .map((s) => `${siteId(s)}:${s.line}`);
    expect(outside).toEqual([]);
  });

  it("no raw SQL outside the helper writes the AdvancePayment table", () => {
    expect(rawWriters().filter((f) => f !== HELPER)).toEqual([]);
  });

  // W-1504 PR-3a (R7): the one writer also writes each customer-credit row, so it must also be the one create door.
  const CREATE = /\badvancePayment\s*\.\s*(create|createMany)\s*\(/;
  const WRITERS = ["debit", "credit", "reverse"].map((v) => `${v}AdvanceBalanceInTx`);
  /** A writer's signature, when its LAST parameter is a required `audit` (no `?`, no default). */
  const requiredAudit = (src: string, name: string) =>
    new RegExp(`function ${name}\\([^]*?,\\s*audit\\s*:[^=?]*?\\)\\s*:\\s*Promise`).test(src);

  it("no advance is created outside the helper (createAdvanceInTx writes its customer-credit.created row)", () => {
    expect(scanSource(CREATE).map((s) => s.file)).toEqual([HELPER]);
    const planted =
      "class P {\n  async sneak(tx: any) {\n    await tx.advancePayment.create({ data });\n  }\n}";
    expect(findCalls("planted.ts", planted, CREATE).map((s) => s.fn)).toEqual(["sneak"]); // red probe
  });

  it("every writer and createAdvanceInTx takes a required audit argument last", () => {
    const src = codeOnly(fs.readFileSync(path.join(API_SRC_ROOT, HELPER), "utf8"));
    for (const name of [...WRITERS, "createAdvanceInTx"])
      expect([name, requiredAudit(src, name)]).toEqual([name, true]);
    const planted = "export async function x(tx: any, audit?: AdvanceAudit): Promise<number> {}";
    expect(requiredAudit(planted, "x")).toBe(false); // red probe: an optional audit fails
    expect(requiredAudit(planted.replace("audit?:", "audit:"), "x")).toBe(true);
  });

  it("the helper's callers are exactly the classified list (count and name)", () => {
    const counts = new Map<string, number>();
    for (const s of scanSource(HELPER_CALL).filter((c) => c.file !== HELPER))
      counts.set(siteId(s), (counts.get(siteId(s)) ?? 0) + 1);
    expect(Object.fromEntries(counts)).toEqual(
      Object.fromEntries(ADVANCE_BALANCE_WRITERS.map((w) => [w.id, w.calls])),
    );
  });

  it("every debit of an advance is a spend the kept-credit set reader knows", () => {
    const debits = scanSource(/\b(debitAdvanceBalanceInTx)\s*\(/)
      .filter((s) => s.file !== HELPER)
      .map(siteId);
    expect(debits).toEqual([...KEPT_CREDIT_SPEND_SITES]);
  });
});
