#!/usr/bin/env node
// W-1503 K2a (ruling 1): the one-shot codemod that gives every spec call of a payment entry the recorder it now needs.
//
// Every public payment entry takes a required `by` (see apps/api/src/invoices/payment-row-writer.ts). About 550 spec
// calls therefore need the extra argument. This script adds `TEST_RECORDER` (apps/api/src/common/testing/test-recorder.ts)
// at the right place of each call, and nothing else: no assertion, no expected value, no other line changes. Run once;
// its output is its own commit. Calls it will not touch are listed so a reviewer can read them.
//
//   node scripts/codemod-payment-recorder.mjs            rewrite the spec and testing files in place
//   node scripts/codemod-payment-recorder.mjs --check    exit 1 when a call still lacks the recorder (no writes)
//
// How a call is recognised: the callee's name (and, where one name means two methods, the file it sits in). Controller
// calls are skipped on purpose: a controller method takes the user, and its service call is what changed.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "apps", "api", "src");
const HELPER = path.join(ROOT, "common", "testing", "test-recorder");
const CHECK = process.argv.includes("--check");
const REC = "TEST_RECORDER";

/**
 * How `by` joins a call. `opts`: it is a key of the opts object argument at `index` (added when the argument is absent).
 * `at`: a positional argument inserted at `index` (appended when the call is shorter).
 */
const SHAPES = {
  recordPayment: { kind: "opts", index: 2 }, // InvoicesService.recordPayment(id, dto, opts)
  recordStandalonePayment: { kind: "opts", index: 1 }, // (dto, opts)
  bookkeepingRecordPayment: { kind: "at", index: 2 }, // BookkeepingService.recordPayment(id, dto, by, opts?)
  importInvoices: { kind: "at", index: 2 }, // (buffer, userId, by, impersonatedBy?)
  importPayments: { kind: "at", index: 2 }, // (buffer, userId, by)
  applyToInvoice: { kind: "at", index: 2 }, // (creditNoteId, invoiceId, by, amount?, guards?)
  settleOrderCreditsInTx: { kind: "at", index: 2 }, // (tx, orderId, by, tenantId?)
  autoApplyOldestCreditsInTx: { kind: "at", index: 3 }, // (tx, invoiceId, customerId, by, opts?)
  autoApplyMemoAcrossInvoices: { kind: "at", index: 1 }, // (creditNoteId, by)
  applyAdvancePaymentToInvoice: { kind: "at", index: 3 }, // (apId, dto, routeCustomerId, by)
  recordDeliveryPaymentInTx: { kind: "at", index: 7 }, // (tx, after, orderIds, amount, method, catalog, baseLabels, by, context?)
  recordDeliveryPayment: { kind: "at", index: 8 }, // the writer: (deps, tx, after, orderIds, amount, method, catalog, baseLabels, by, context?)
  createAdvancePayment: { kind: "at", index: 2 }, // CustomersService.createAdvancePayment(customerId, dto, by, opts?)
  createAdvanceInTx: { kind: "at", index: 2 }, // (tx, data, by, audit)
};

/** A receiver that is a controller, not a service: its signature did not change. */
const CONTROLLER_RECEIVER = /^(c|ctrl|controller|\w*Controller)$/;
/** Bookkeeping's `recordPayment` has the `by` positional; everything else called `recordPayment` is the invoice service's. */
const BOOKKEEPING_RECEIVER = /^(bookkeeping|bookkeeping\(\)|ledger|s\.bookkeeping)$/;

/** The shape for one call, or null when it is not a call this script owns. */
function shapeFor(name, recv, file) {
  if (!Object.hasOwn(SHAPES, name) && name !== "recordPayment") return null;
  if (recv && CONTROLLER_RECEIVER.test(recv)) return null;
  if (name === "recordPayment") {
    if (file.startsWith("vendor-bills/")) return null; // VendorBillsService.recordPayment: a different method
    const isBookkeeping =
      BOOKKEEPING_RECEIVER.test(recv) ||
      file.startsWith("bookkeeping/") ||
      /(^|\.)bookkeeping\(/.test(recv);
    return isBookkeeping ? SHAPES.bookkeepingRecordPayment : SHAPES.recordPayment;
  }
  // A bare call (no receiver) is a spec's own helper, or the writer function itself: only the writer is ours.
  if (!recv && !["recordDeliveryPayment", "createAdvanceInTx"].includes(name)) return null;
  return SHAPES[name];
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") walk(p, out);
    } else if (
      /\.ts$/.test(e.name) &&
      (/\.spec\.ts$/.test(e.name) || p.includes(`${path.sep}testing${path.sep}`))
    )
      out.push(p);
  }
  return out;
}

function importLine(file) {
  let rel = path.relative(path.dirname(file), HELPER).split(path.sep).join("/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return `import { ${REC} } from "${rel}";\n`;
}

const skipped = [];
let touched = 0;
let calls = 0;
let missing = 0;

for (const file of walk(ROOT)) {
  if (file === `${HELPER}.ts`) continue;
  const text = fs.readFileSync(file, "utf8");
  if (!Object.keys(SHAPES).some((n) => text.includes(n)) && !text.includes("recordPayment"))
    continue;
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const edits = []; // { start, end, text }: a replacement of text[start, end), an insertion when start === end
  const insert = (pos, t) => edits.push({ start: pos, end: pos, text: t });
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const name = ts.isPropertyAccessExpression(c)
        ? c.name.text
        : ts.isIdentifier(c)
          ? c.text
          : null;
      const recv = ts.isPropertyAccessExpression(c)
        ? c.expression.getText(sf).replace(/\s+/g, "")
        : "";
      const shape = name && shapeFor(name, recv, rel);
      if (shape) {
        const args = n.arguments;
        const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        const already =
          args.some((x) => ts.isSpreadElement(x)) ||
          args.some((a) => a.getText(sf).includes(REC) || /\bby\s*:/.test(a.getText(sf)));
        if (already) {
          // done on an earlier run
        } else if (CHECK) {
          missing++;
          console.log(`MISSING ${rel}:${line} ${recv ? recv + "." : ""}${name}`);
        } else {
          calls++;
          if (shape.kind === "opts") {
            const a = args[shape.index];
            if (args.length < shape.index) {
              skipped.push(`${rel}:${line} ${name}: fewer arguments than expected`);
            } else if (!a) {
              insert(
                args.length ? args[args.length - 1].getEnd() : n.getEnd() - 1,
                `${args.length ? ", " : ""}{ by: ${REC} }`,
              );
            } else if (ts.isObjectLiteralExpression(a)) {
              insert(a.getStart() + 1, ` by: ${REC},`);
            } else if (a.getText(sf) === "undefined") {
              edits.push({ start: a.getStart(), end: a.getEnd(), text: `{ by: ${REC} }` });
            } else {
              insert(a.getStart(), `{ ...(`);
              insert(a.getEnd(), `), by: ${REC} }`);
              skipped.push(
                `${rel}:${line} ${name}: opts is a variable, spread into { ...opts, by }`,
              );
            }
          } else {
            if (args.length < shape.index) {
              skipped.push(
                `${rel}:${line} ${name}: fewer arguments than expected (${args.length} < ${shape.index})`,
              );
            } else if (args.length === shape.index) {
              insert(
                args.length ? args[args.length - 1].getEnd() : n.getEnd() - 1,
                `${args.length ? ", " : ""}${REC}`,
              );
            } else {
              insert(args[shape.index].getStart(), `${REC}, `);
            }
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!edits.length) continue;
  // apply from the end so earlier offsets stay valid
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start || b.end - a.end))
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  if (!out.includes(`{ ${REC} }`)) {
    const m = /^import [^\n]*;\n/m.exec(out);
    out = m
      ? out.slice(0, m.index + m[0].length) + importLine(file) + out.slice(m.index + m[0].length)
      : importLine(file) + out;
  }
  fs.writeFileSync(file, out);
  touched++;
}

if (CHECK) {
  console.log(`${missing} call(s) without the recorder`);
  process.exit(missing ? 1 : 0);
}
console.log(`rewrote ${calls} call(s) in ${touched} file(s); ${skipped.length} needed a decision:`);
for (const s of skipped) console.log(`  ${s}`);
