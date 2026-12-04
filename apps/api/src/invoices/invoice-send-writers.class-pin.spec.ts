import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * B1659 class pin (chair Lens 07:00Z, after r2-a's beta O-18): the DRAFT to SENT step has ONE locked writer, `markSent`,
 * which refuses an out-of-step order (`assertSendInStep` on the locked row), plus the deposit flip, which asks the same
 * judge (`isOrderInStep`). A new writer of an issued status, or a new caller of `nextSentStatus`, fails this spec until
 * it joins that choke point. The delivery-payment finalize is a known LATER row (PR-F), pinned at its one site.
 */
const SRC = join(__dirname, "..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.ts$/.test(name) && !/\.(spec|test)\.ts$/.test(name)) out.push(full);
  }
  return out;
}

function hits(pattern: RegExp): string[] {
  const found: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = relative(SRC, file).split("\\").join("/");
    if (rel.startsWith("common/testing/") || rel.includes("/testing/")) continue; // test harness stubs
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (pattern.test(line)) found.push(`${rel}:${i + 1}`);
      });
  }
  return found.map((h) => h.replace(/:\d+$/, "")).sort();
}

describe("B1659: every DRAFT to SENT writer is behind the send choke point", () => {
  it("`status: InvoiceStatus.SENT` is written in exactly one place: the deposit flip (it asks isOrderInStep)", () => {
    expect(hits(/status:\s*InvoiceStatus\.SENT\b/)).toEqual(["invoices/invoices.service.ts"]);
  });

  it("`nextSentStatus(` is called in exactly one place: markSent (the definition is not a call)", () => {
    expect(hits(/(?<!function )nextSentStatus\(/)).toEqual(["invoices/invoices.service.ts"]);
  });

  it("markSent and readSendSnapshot refuse an out-of-step DRAFT on the locked row; the deposit flip asks the same judge", () => {
    const svc = readFileSync(join(SRC, "invoices/invoices.service.ts"), "utf8");
    expect(svc).toMatch(
      /sendRefusal\(locked\.status, emailSent\);[\s\S]{0,160}assertSendInStep\(tx, locked, emailSent\)/,
    );
    expect(svc).toMatch(/isOrderInStep\(this\.prisma\.forTenant\(\), order\.id\)/);
    const snap = readFileSync(join(SRC, "invoices/invoice-send-snapshot.ts"), "utf8");
    expect(snap).toMatch(
      /sendRefusal\(locked\.status\);[\s\S]{0,160}assertSendInStep\(tx, locked\)/,
    );
  });

  it("a DRAFT-to-SENT ternary exists only in nextSentStatus (markSent's helper) and the known LATER writer: delivery payment (PR-F)", () => {
    expect(hits(/\?\s*InvoiceStatus\.SENT\b/)).toEqual([
      "invoices/delivery-payment-writer.ts",
      "invoices/invoice-send-guard.ts",
    ]);
  });
});
