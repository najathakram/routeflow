/**
 * W-1503 H-2 (M1-16): source-scan pin over every write that sets an `InvoicePayment` row's `status`. A row can become VOID
 * only through a writer that (1) dates the void in the same `data` object (`voidedAt`, `withVoidStamp`, or `bouncedAt`
 * for the bounce writer, which keeps bouncedAt only) and (2) writes its `payment.*` audit row through payment-audit.ts. `voidDateOf`
 * (`@routeflow/pricing`) reads `voidedAt ?? bouncedAt`, so a VOID with neither date would be dated by `createdAt`.
 *
 * Counted: `invoicePayment.update(` / `.updateMany(` / `.upsert(` (also the chained `.invoicePayment\n.updateMany(` form)
 * whose `data` names `status`, and any raw `UPDATE "InvoicePayment"` that sets `status`. Comment lines are ignored;
 * `*.spec.ts`, `*.test.ts` and `testing/` helpers are excluded. A new status writer fails the build until it is listed.
 */

import * as fs from "fs";
import * as path from "path";

const SRC_ROOT = path.resolve(__dirname, "..");

/** The status writers, per file, in source order. */
const TABLE: Record<string, { writers: string[]; markers: string[] }> = {
  "invoices/payment-void-tx.ts": {
    writers: ["voidPaymentInTx: status VOID with voidedAt (the one single-payment void writer)"],
    markers: ["auditPaymentEvent("],
  },
  // C1b: both writers moved verbatim from invoices.service.ts (L-391: re-pointed, not weakened)
  "invoices/invoice-payments.ts": {
    writers: ["setCheckStatus BOUNCED: compare-and-swap to VOID with bouncedAt"],
    markers: [
      "payAudit.withVoidStamp(", // updatePayment stamps the void here, then hands the row to the one row-edit writer
      "payAudit.auditPaymentBounce(",
    ],
  },
};

const stripComments = (src: string) =>
  src
    .split("\n")
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? "" : l))
    .join("\n");

/** The text between the bracket at `open` and its match. */
function balanced(src: string, open: number): string {
  const pair: Record<string, string> = { "(": ")", "{": "}" };
  const close = pair[src[open]];
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === src[open]) depth++;
    else if (src[i] === close && --depth === 0) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

type StatusWrite = { at: number; data: string };

/** Every InvoicePayment update whose `data` names `status`, with that `data` object's text. */
function statusWrites(source: string): StatusWrite[] {
  const src = stripComments(source);
  const out: StatusWrite[] = [];
  const call = /\.invoicePayment\s*\.(update|updateMany|upsert)\s*\(/g;
  for (let m = call.exec(src); m; m = call.exec(src)) {
    const args = balanced(src, m.index + m[0].length - 1);
    const d = /\b(data|update)\s*:\s*(\{|([A-Za-z_$][\w$]*))/.exec(args);
    if (!d) continue;
    let data: string;
    if (d[3]) {
      // `data: written`: what that name was last bound to before this call, an object literal or a call
      // (`withVoidStamp(status, { ... })`, whose name is kept so `dated` can read it).
      const bind = new RegExp(`\\b(?:const|let)\\s+${d[3]}\\s*=\\s*(?:([\\w$.]+)\\s*\\(|\\{)`, "g");
      const decl = [...src.slice(0, m.index).matchAll(bind)].pop();
      if (!decl) throw new Error(`statusWrites: cannot resolve data: ${d[3]}`);
      const body = balanced(src, decl.index! + decl[0].length - 1);
      data = decl[1] ? `${decl[1]}(${body})` : body;
    } else data = balanced(args, d.index + d[0].length - 1);
    if (/(^|[\s,{])status\s*:/.test(data)) out.push({ at: m.index, data });
  }
  return out;
}

/**
 * A write dates its void when its data names voidedAt or bouncedAt, or goes through `withVoidStamp` (payment-audit.ts),
 * whose own stamp payment-audit-writers.spec.ts proves on updatePayment.
 */
const dated = (w: StatusWrite) => /\b(voidedAt|bouncedAt|withVoidStamp)\b/.test(w.data);

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory())
      return e.name === "testing" || e.name === "node_modules" ? [] : sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) ? [p] : [];
  });
}

describe("InvoicePayment status writers (H-2, M1-16)", () => {
  const found = new Map<string, StatusWrite[]>();
  const rawStatus: string[] = [];
  for (const file of sourceFiles(SRC_ROOT)) {
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(SRC_ROOT, file).split(path.sep).join("/");
    const writes = statusWrites(src);
    if (writes.length) found.set(rel, writes);
    if (
      /UPDATE\s+\\?"InvoicePayment\\?"[\s\S]{0,200}?\bSET\b[\s\S]{0,200}?"status"/i.test(
        stripComments(src),
      )
    )
      rawStatus.push(rel);
  }

  it("every file with a status writer is in the table, with its count", () => {
    const counts = Object.fromEntries([...found].map(([f, w]) => [f, w.length]));
    const expected = Object.fromEntries(
      Object.entries(TABLE).map(([f, r]) => [f, r.writers.length]),
    );
    expect(counts).toEqual(expected);
  });

  it("every status writer dates the void in the same data object", () => {
    const undated = [...found].flatMap(([f, ws]) => ws.filter((w) => !dated(w)).map(() => f));
    expect(undated).toEqual([]);
  });

  it("each listed file writes its audit row through payment-audit.ts", () => {
    const missing = Object.entries(TABLE).flatMap(([f, r]) => {
      const src = stripComments(fs.readFileSync(path.join(SRC_ROOT, f), "utf8"));
      return r.markers.filter((mk) => !src.includes(mk)).map((mk) => `${f}: ${mk}`);
    });
    expect(missing).toEqual([]);
  });

  // W-1900: census follows the writer move: updatePayment's row write and its payment.edited audit live in payment-row-writer.ts
  it("the one row-edit writer writes the edit's audit row through payment-audit.ts", () => {
    const src = stripComments(
      fs.readFileSync(path.join(SRC_ROOT, "invoices/payment-row-writer.ts"), "utf8"),
    );
    expect(src).toContain("auditPaymentEdit(");
  });

  // W-1899 D3: a status VOID on a stored non-VOID row is the staff void (advance returns, run-advance reversal, audit
  // reason), never a direct write by the edit. The delegate runs before the edit opens its transaction.
  it("the edit never writes VOID over a non-VOID row: updatePayment delegates it first", () => {
    const src = stripComments(
      fs.readFileSync(path.join(SRC_ROOT, "invoices/invoice-payments.ts"), "utf8"),
    );
    const edit = src.slice(src.indexOf("export async function updatePayment("));
    const delegate = edit.indexOf("voidThroughOpener(");
    expect(delegate).toBeGreaterThan(-1);
    expect(delegate).toBeLessThan(edit.indexOf("withPaymentEditRef("));
  });

  it("no raw UPDATE sets an InvoicePayment status", () => {
    expect(rawStatus).toEqual([]);
  });

  it("probe: the scanner flags an undated VOID write and passes a dated one (L-377)", () => {
    const bad = `await tx.invoicePayment.update({ where: { id }, data: { status: "VOID" as any } });`;
    const chained = `await tx.invoicePayment\n  .updateMany({ where: { id }, data: { status: "VOID" } });`;
    const good = `await tx.invoicePayment.update({ where: { id }, data: { status: "VOID", voidedAt: now } });`;
    const other = `await tx.invoicePayment.update({ where: { id, status: "PAID" }, data: { amount: 1 } });`;
    const named = `const written = { amount, status: s };\nawait tx.invoicePayment.update({ where: { id }, data: written });`;
    const namedDated = `const written = { status: s, ...(v && { voidedAt: now }) };\nawait tx.invoicePayment.update({ where: { id }, data: written });`;
    expect(statusWrites(named).map(dated)).toEqual([false]);
    expect(statusWrites(namedDated).map(dated)).toEqual([true]);
    const stamped = `const written = withVoidStamp(p.status, { status: s });\nawait tx.invoicePayment.update({ where: { id }, data: written });`;
    const unstamped = `const written = merge(p, { status: s });\nawait tx.invoicePayment.update({ where: { id }, data: written });`;
    expect(statusWrites(stamped).map(dated)).toEqual([true]);
    expect(statusWrites(unstamped).map(dated)).toEqual([false]);
    expect(statusWrites(bad).map(dated)).toEqual([false]);
    expect(statusWrites(chained).map(dated)).toEqual([false]);
    expect(statusWrites(good).map(dated)).toEqual([true]);
    expect(statusWrites(other)).toEqual([]);
  });
});
