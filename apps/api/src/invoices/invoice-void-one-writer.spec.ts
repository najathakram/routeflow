import "reflect-metadata";
import * as fs from "fs";
import * as path from "path";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { UnvoidInvoiceDto } from "./dto/unvoid-invoice.dto";
import { VoidInvoiceDto } from "./dto/void-invoice.dto";

/**
 * W-1504 PR-2 (R4; plan-w1504 ruling, option B): ONE audited invoice void.
 *   T-one-writer: the VOID claim lives only in invoice-void-tx.ts, so nothing in src voids an invoice without its row.
 *   Release inside: no file that calls voidInvoiceInTx( also calls releaseWalletPaymentsInTx( (the release runs inside
 *     the void, after its before snapshot; a caller releasing first would hide the money from the row, T7).
 *   why required: InvoicesService.voidInvoiceInTx takes `why` with no default, so tsc finds every caller.
 *   T5r (DTO half): a reason over AUDIT_REASON_MAX is a 400 at the DTO, before the service runs.
 */
const SRC = path.resolve(__dirname, "..");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "testing" ? [] : walk(p);
    return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Comments out, so a doc line naming a call never counts as one. */
const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** The VOID claim: a status-guarded updateMany that writes VOID. */
const CLAIM =
  /updateMany\(\s*\{\s*where:\s*\{\s*id[^}]*status:\s*\{\s*(?:not|notIn):\s*\[?InvoiceStatus\.VOID[^}]*\}\s*\}\s*,\s*data:\s*\{\s*status:\s*InvoiceStatus\.VOID\s*\}/;

/** The files (relative to src) whose code holds the VOID claim. */
function claimSites(files: Array<{ rel: string; src: string }>): string[] {
  return files.filter((f) => CLAIM.test(strip(f.src))).map((f) => f.rel);
}

/** A call of `name(` that is not its own definition (`async name(` or `function name(`). */
const calls = (src: string, name: string) =>
  new RegExp(`(?<!async |function )\\b${name}\\(`).test(strip(src));

const files = walk(SRC).map((p) => ({
  rel: path.relative(SRC, p).replace(/\\/g, "/"),
  src: fs.readFileSync(p, "utf8"),
}));

describe("W-1504 PR-2: one audited invoice void", () => {
  it("T-one-writer: the VOID claim lives only in invoices/invoice-void-tx.ts", () => {
    expect(claimSites(files)).toEqual(["invoices/invoice-void-tx.ts"]);
  });

  it("T-one-writer is watched: a second claim in a fixture is found", () => {
    const claim = `await tx.invoice.updateMany({ where: { id, status: { not: InvoiceStatus.VOID } }, data: { status: InvoiceStatus.VOID } });`;
    expect(
      claimSites([
        { rel: "invoices/invoice-void-tx.ts", src: claim },
        {
          rel: "elsewhere/rogue-void.ts",
          src: `async function rogue(tx: any, id: string) { ${claim} }`,
        },
        { rel: "elsewhere/doc-only.ts", src: `// ${claim}` },
      ]),
    ).toEqual(["invoices/invoice-void-tx.ts", "elsewhere/rogue-void.ts"]);
  });

  it("no file that calls voidInvoiceInTx( also calls releaseWalletPaymentsInTx( (the release runs inside the void)", () => {
    const both = files
      .filter((f) => calls(f.src, "voidInvoiceInTx") && calls(f.src, "releaseWalletPaymentsInTx"))
      .map((f) => f.rel);
    expect(both).toEqual([]);
    // and the void's callers are the known ones (W-1726 PR1b: the runner's draft void, no release call of its own)
    expect(files.filter((f) => calls(f.src, "voidInvoiceInTx")).map((f) => f.rel)).toEqual([
      "invoices/invoices.service.ts",
      "orders/correction-void-draft.ts",
      "orders/order-cancel-tx.ts",
    ]);
  });

  it("InvoicesService.voidInvoiceInTx takes a required why (no default, not optional)", () => {
    const svc = files.find((f) => f.rel === "invoices/invoices.service.ts")!.src;
    expect(svc).toMatch(
      /async voidInvoiceInTx\(tx: any, id: string, orderId: string \| null, why: voidTx\.InvoiceVoidWhy\)/,
    );
  });

  it("T5r: a reason of AUDIT_REASON_MAX + 1 characters is refused at the DTO; an absent or 500-character one passes", async () => {
    const errs = async (body: object) =>
      (await validate(plainToInstance(VoidInvoiceDto, body))).map((e) => e.property);
    expect(await errs({ reason: "x".repeat(501) })).toEqual(["reason"]);
    expect(await errs({ reason: "x".repeat(500) })).toEqual([]);
    expect(await errs({})).toEqual([]);
  });

  it("commit 3: the unvoid reason is capped at AUDIT_REASON_MAX at the DTO; the restriction ack still validates beside it", async () => {
    const errs = async (body: object) =>
      (await validate(plainToInstance(UnvoidInvoiceDto, body))).map((e) => e.property);
    expect(await errs({ reason: "x".repeat(501) })).toEqual(["reason"]);
    expect(await errs({ reason: "x".repeat(500) })).toEqual([]);
    expect(await errs({})).toEqual([]);
  });
});
