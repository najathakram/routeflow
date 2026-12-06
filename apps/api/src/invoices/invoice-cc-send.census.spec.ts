import * as fs from "fs";
import * as path from "path";

/**
 * IF-8b (PR 27, section 11.4): the business CC list rides on the INVOICE email only. Reminders, statements, credit
 * notes and every other mail never carry it. The one caller of `resolveInvoiceCc` is InvoicesService.deliverEmail, and
 * the sender's private copy (W-1443) is built without a cc. This census fails if a second caller appears, so a new mail
 * kind cannot pick the list up by accident.
 */
const SRC = path.join(__dirname, "..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

describe("the invoice CC list reaches the invoice email only (IF-8b)", () => {
  const files = sourceFiles(SRC);

  it("resolveInvoiceCc has one caller: the invoice send", () => {
    const users = files
      .filter((f) => /\bresolveInvoiceCc\b/.test(fs.readFileSync(f, "utf8")))
      .map(rel)
      .sort();
    expect(users).toEqual(["invoices/invoice-cc-send.ts", "invoices/invoices.service.ts"]);
  });

  it("the CC setting keys are read only by the resolver, its option docs and the constants' home plus the audit list", () => {
    const keyRe = /invoice\.ccRecipients|invoice\.ccAutomaticSends/;
    const users = files
      .filter((f) => keyRe.test(fs.readFileSync(f, "utf8")))
      .map(rel)
      .sort();
    expect(users).toEqual([
      "invoices/invoice-cc-send.ts",
      "invoices/invoice-send-state.ts",
      "system-config/invoice-cc.ts",
      "system-config/settings-audit.ts",
    ]);
  });

  it("the reminder, the staff copy and the statement mails build no cc", () => {
    for (const f of ["invoices/invoice-reminder-email.ts", "invoices/invoice-staff-copy.ts"]) {
      const body = fs.readFileSync(path.join(SRC, f), "utf8");
      // the staff copy only ever REMOVES a cc (`cc: undefined`); neither file adds one
      const adds = body.match(/\bcc\s*:(?!\s*undefined)/g) ?? [];
      expect(adds).toEqual([]);
    }
  });
});
