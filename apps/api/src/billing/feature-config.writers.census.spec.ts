import * as fs from "fs";
import * as path from "path";

/**
 * W-2589: every writer of TenantFeatureConfig passes the check before the invoice switch, or holds the row. A new
 * writer fails here: give it the check (`invoices/invoice-led-change-guard.ts`), then add it to WRITERS.
 */
const SRC = path.join(__dirname, "..");
const WRITE =
  /\btenantFeatureConfig\s*\??\.\s*(?:create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\s*\(/g;
const NESTED = /\bfeatureConfigs\s*:\s*\{\s*(?:create|createMany|upsert|update|updateMany|connect)/;

/** file -> the methods that write -> the call each must make before writing. */
const WRITERS: Record<string, Record<string, string>> = {
  "billing/feature-config.service.ts": {
    // writeIfStillAs is reached only through setUnlocked and writeInvoicePair
    writeIfStillAs: "",
    writeInvoicePair: "this.checkInvoiceSwitch(",
    setUnlocked: "this.checkInvoiceSwitch(",
    setAuditedInTx: "this.checkInvoiceSwitch(",
    clearUnlocked: "this.checkInvoiceSwitch(",
  },
  // a restore cannot ask a question: it holds the row
  "billing/tenant-config-snapshot.service.ts": { applySnapshot: "this.planGuarded(" },
};

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const files = sources(SRC).map((p) => ({
  rel: path.relative(SRC, p).split(path.sep).join("/"),
  text: fs.readFileSync(p, "utf8"),
}));

/** The class methods of a file, each as [name, body]: a method starts at two spaces of indent. */
function methods(text: string): [string, string][] {
  const parts = text.split(/^ {2}(?=(?:(?:private|public|protected|async|static) )*\w+\()/m);
  return parts.map((p) => [
    /^(?:(?:private|public|protected|async|static) )*(\w+)/.exec(p)?.[1] ?? "",
    p,
  ]);
}

describe("writers of tenantFeatureConfig", () => {
  it("every writer of tenantFeatureConfig passes the check or holds the row", () => {
    expect(files.length).toBeGreaterThan(500); // the walk saw the tree
    const found = files.flatMap((f) =>
      methods(f.text)
        .filter(([, body]) => body.match(WRITE))
        .map(([name]) => `${f.rel}#${name}`),
    );
    const known = Object.entries(WRITERS).flatMap(([file, m]) =>
      Object.keys(m).map((name) => `${file}#${name}`),
    );
    expect(found.sort()).toEqual(known.sort());
    expect(files.filter((f) => NESTED.test(f.text)).map((f) => f.rel)).toEqual([]);

    for (const [file, m] of Object.entries(WRITERS)) {
      const bodies = new Map(methods(files.find((f) => f.rel === file)!.text));
      for (const [name, check] of Object.entries(m)) {
        const body = bodies.get(name)!;
        const write = body.search(new RegExp(WRITE.source));
        expect([name, body.indexOf(check) >= 0 && body.indexOf(check) <= write]).toEqual([
          name,
          true,
        ]);
      }
    }
  });

  it("the guard holds the restore's row for this switch too", () => {
    const snapshot = files.find((f) => f.rel === "billing/tenant-config-snapshot.service.ts")!.text;
    const planGuarded = new Map(methods(snapshot)).get("planGuarded")!;
    expect(planGuarded).toContain("invoiceLedBlockers(");
    expect(planGuarded).toContain("INVOICE_SWITCH_OPEN_WORK");
  });
});
