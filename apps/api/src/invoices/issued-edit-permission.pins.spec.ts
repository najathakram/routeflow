/**
 * IF-2c (PR 12c) structural pins: who may edit an issued invoice has ONE answer, `mayEditIssuedInvoice`
 * (invoices/issued-edit-permission.ts), and it is what the edit decider's callers feed it, and what an invoice-led
 * sale's delivered-line correction reads as `mayCorrectIssued` (R-1158, "billing sells"); `isAdminInTenant` stays the
 * one admin predicate (common/admin-in-tenant.ts) for the overpay allowance and the filed-month mode. The predicate
 * never reads the global permissions mode.
 */
import fs from "node:fs";
import path from "node:path";

const SRC = path.join(__dirname, "..");
const strip = (code: string) =>
  code
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/.*$/gm, (m, lead: string) => lead + " ".repeat(m.length - lead.length));

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(path.join(dir, e.name));
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)
      ? [path.join(dir, e.name)]
      : [];
  });
}
const sources = walk(SRC).map((file) => ({
  rel: path.relative(SRC, file).replace(/\\/g, "/"),
  src: strip(fs.readFileSync(file, "utf8")),
}));
const definitions = (name: string) =>
  sources
    .filter(({ src }) =>
      new RegExp(
        `\\bfunction\\s+${name}\\b|\\b(?:const|let|var)\\s+${name}\\s*=|\\b${name}\\s*:\\s*(?:async\\s*)?\\(`,
      ).test(src),
    )
    .map(({ rel }) => rel);
const file = (rel: string) => sources.find((s) => s.rel === rel)!.src;

/** The files that feed the edit decider (`invoiceEditDecision`) its "who may edit" input. */
const DECIDER_CALLERS = [
  "invoices/invoice-edit-policy.ts",
  "invoices/locked-invoice-edit.ts",
  "invoices/correction/invoice-line-to-order-edit.ts",
];

describe("IF-2c: who may edit an issued invoice (pins)", () => {
  it("one definition of `mayEditIssuedInvoice`, and `isAdminInTenant` still has one", () => {
    expect(definitions("mayEditIssuedInvoice")).toEqual(["invoices/issued-edit-permission.ts"]);
    expect(definitions("isAdminInTenant")).toEqual(["common/admin-in-tenant.ts"]);
  });

  it("the edit decider's callers ask `mayEditIssuedInvoice`, never the bare admin check", () => {
    for (const rel of DECIDER_CALLERS) {
      const src = file(rel);
      expect([rel, /\bisAdminInTenant\s*\(/.test(src)]).toEqual([rel, false]);
    }
    expect(file("invoices/invoices.service.ts")).toMatch(/\bmayEditIssuedInvoice\s*\(/);
    expect(file("invoices/invoice-edit-policy.ts")).toMatch(/\bmayEditIssuedInvoice\s*\(/);
    expect(file("invoices/correction/invoice-line-to-order-edit.ts")).toMatch(
      /\bmayEditIssuedInvoice\s*\(/,
    );
  });

  it("an invoice-led sale's correction asks `mayEditIssuedInvoice`, never the bare admin check (R-1158)", () => {
    const facts = file("orders/delivered-line-facts.ts");
    expect(facts).toMatch(/\bmayEditIssuedInvoice\s*\(/);
    expect(facts).not.toMatch(/\bisAdminInTenant\s*\(/);
    expect(facts).toMatch(/mayCorrectIssued:\s*invoiceLed\s*&&\s*\(await i\.mayEditIssued\(\)\)/);
  });

  it("the predicate never reads the global permissions mode", () => {
    const src = file("invoices/issued-edit-permission.ts");
    expect(src).not.toMatch(/\bPERMISSIONS_MODE\b|\.mode\s*\(/);
  });
});
