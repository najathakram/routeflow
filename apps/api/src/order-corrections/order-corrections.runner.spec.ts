jest.mock("@nestjs/core", () => ({ NestFactory: { createApplicationContext: jest.fn() } }));

import { NestFactory } from "@nestjs/core";
import { formatReport, formatResult, runOrderCorrections } from "./order-corrections.runner";
import { planSha, type Figures, type Plan } from "./order-corrections.plan";
import type { OpReport } from "./order-corrections.service";

const figs = (total: string, qty: number, lines: number): Figures => ({
  order: { total: "103.20" },
  feeInvoicedQty: qty,
  invoices: [
    {
      id: "i1",
      status: "PARTIAL",
      total,
      paid: "40.00",
      balance: (Number(total) - 40).toFixed(2),
      lines,
    },
  ],
});
const planObj = {
  tenantId: "t-1",
  actorUserId: "u-1",
  reason: "r",
  ops: [
    {
      id: "B1",
      kind: "restate",
      orderId: "o1",
      feeLineId: "l1",
      expectBefore: figs("100.00", 0, 1),
      expectAfter: figs("103.20", 1, 2),
    },
  ],
};
const text = JSON.stringify(planObj);
const base = {
  tenant: "t-1",
  plan: "p.json",
  apply: true,
  confirmPlan: planSha(text),
  backup: true,
  liveTenantOverride: false,
};

describe("runOrderCorrections refuses before the module is booted", () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  beforeEach(() => {
    lines.length = 0;
    (NestFactory.createApplicationContext as jest.Mock).mockClear();
  });
  it.each([
    ["no backup flag", { ...base, backup: false }, text, /--i-have-a-fresh-backup/],
    ["tenant mismatch", { ...base, tenant: "t-2" }, text, /--tenant does not equal/],
    ["plan sha mismatch", { ...base, confirmPlan: "nope" }, text, /--confirm-plan/],
    ["a bad plan file", base, "{", /not valid JSON/],
  ])("%s", async (_name, args, planText, re) => {
    expect(await runOrderCorrections(args, planText as string, { log })).toBe(1);
    expect(lines.join("\n")).toMatch(re as RegExp);
    expect(NestFactory.createApplicationContext).not.toHaveBeenCalled();
  });
});

describe("formatReport", () => {
  const plan = planObj as unknown as Plan;
  const report: OpReport = {
    id: "B1",
    kind: "restate",
    state: "apply",
    reading: {
      figures: figs("100.00", 0, 1),
      lineName: "Card processing fee",
      facts: {
        liveInvoices: 1,
        feeTaxed: false,
        feeIsCatalog: false,
        feeLineLive: true,
        unlinkedInvoiceLines: 0,
        creditPaid: [],
      },
      side: {
        customerBalance: "60.00",
        customerCredit: "0.00",
        creditNotes: 0,
        commissionRows: 0,
        ledgerRows: 0,
        outbound: 0,
      },
    },
    preview: figs("103.20", 1, 2),
  };
  it("prints figures and ids only, the summary, the plan sha and the exact apply command", () => {
    const out = formatReport(plan, [report], "SHA", { tenant: "t-1", plan: "p.json" }).join("\n");
    expect(out).toContain("op B1 restate order o1 fee line l1: APPLY");
    expect(out).toContain("expectBefore");
    expect(out).toContain("preview");
    expect(out).toContain("payments kept; no overpay; nothing sent");
    expect(out).toContain("plan sha256 SHA");
    expect(out).toContain("--apply --confirm-plan SHA --i-have-a-fresh-backup");
    expect(out).not.toContain("Card processing fee"); // no name is ever printed
  });
});

describe("formatReport, kind cut (W-1726)", () => {
  const cutFigs = (qty: number, stock: number): Figures => ({
    order: { total: (qty * 10).toFixed(2) },
    line: { id: "l1", qty, invoicedQty: qty, deliveredQty: qty },
    stock,
    commissionRows: 0,
    ledgerRows: 0,
    invoices: [],
  });
  const op = {
    id: "C1",
    kind: "cut",
    orderId: "o1",
    lineId: "l1",
    toQty: 20,
    voidDraftId: "i2",
    expectBefore: cutFigs(40, -40),
    expectAfter: cutFigs(20, -20),
  };
  const plan = { ...planObj, ops: [op] } as unknown as Plan;
  const reading = {
    figures: cutFigs(40, -40),
    lineName: "Acme cola",
    facts: {
      liveInvoices: 2,
      feeTaxed: false,
      feeIsCatalog: true,
      feeLineLive: true,
      unlinkedInvoiceLines: 0,
      creditPaid: [],
    },
    side: {
      customerBalance: "0.00",
      customerCredit: "0.00",
      creditNotes: 0,
      commissionRows: 0,
      ledgerRows: 0,
      outbound: 0,
    },
  };
  const print = (over: Partial<OpReport>) =>
    formatReport(
      plan,
      [
        {
          id: "C1",
          kind: "cut",
          state: "apply",
          reading,
          preview: cutFigs(20, -20),
          invoiceLed: false,
          ...over,
        },
      ],
      "SHA",
      { tenant: "t-1", plan: "p.json" },
    ).join("\n");

  it("names the line, qty from and to, billed, delivered and stock figures, the edit's answer and the setting", () => {
    const out = print({});
    expect(out).toContain("op C1 cut order o1 line l1 qty 40 -> 20, voids draft i2: APPLY");
    expect(out).toContain("line qty 40 invoicedQty 40 deliveredQty 40 | stock -40");
    expect(out).toContain("line qty 20 invoicedQty 20 deliveredQty 20 | stock -20");
    expect(out).toContain("the order edit accepts the cut; invoice-led off");
    expect(out).toContain("nothing is sent");
    expect(out).toContain('its page will show "Revised" to the customer');
    expect(out).toContain("raising the line again afterwards makes the paid invoice PARTIAL");
    expect(out).not.toContain("Acme cola");
    expect(out.trim().split("\n").pop()).toContain("to apply:");
  });
  it("a refusal prints its one line", () => {
    const why = "not cut: the invoice is not a draft; nothing was voided";
    const out = print({ state: "refuse", why, preview: null });
    expect(out).toContain(`voids draft i2: REFUSE (${why})`);
    expect(out).toContain("the order edit does not cut");
  });
});

describe("formatResult (W-1726)", () => {
  const done = { applied: ["C1"], alreadyApplied: [] };

  it("says a saved cut first, and never to restore a backup over it", () => {
    const out = formatResult({ ...done, stopped: { id: "C1", why: "x", saved: true } });
    expect(out[0]).toContain("the cut IS saved");
    expect(out.join(" ")).not.toContain("owner's call");
  });
  it("a refusal that wrote nothing says nothing about a backup; a warning is printed", () => {
    const out = formatResult({
      applied: [],
      alreadyApplied: ["C1"],
      warnings: ["op C1: another run did this already"],
      stopped: { id: "C2", why: "not cut: y; nothing was voided", nothingWritten: true },
    }).join(" ");
    expect(out).toContain("WARNING op C1: another run did this already");
    expect(out).not.toContain("backup");
  });
  it("any other stop keeps the backup wording", () => {
    const out = formatResult({ ...done, stopped: { id: "B2", why: "z" } }).join(" ");
    expect(out).toContain("restoring the backup is the owner's call");
  });
});
