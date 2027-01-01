/**
 * W-1486 fix round 3: the footer text must never be able to hang the PDF render. react-pdf's paginate loops forever (and
 * blocks the API's event loop) once the page's bottom padding leaves no room for the body, so the footer's line count is
 * capped (INVOICE_FOOTER_MAX_LINES). This renders the real template with the real renderer in a child process (the
 * renderer cannot load under Jest) and fails, never hangs, if a footer gets through uncapped: the child is killed at
 * CHILD_TIMEOUT_MS and the per-test timeout is explicit.
 */
import { spawnSync } from "child_process";
import * as path from "path";
import { INVOICE_FOOTER_MAX_LINES, INVOICE_FOOTER_TEXT_MAX } from "./invoice-layout";

const CHILD_TIMEOUT_MS = 20000;
const TEST_TIMEOUT_MS = 30000;
const API_DIR = path.join(__dirname, "..", "..");

// The child: the real template and the real renderer in plain node (ts-node, transpile only). argv: template path, footer JSON, invoice fields JSON.
const CHILD = `
const React = require("react");
const { renderToBuffer } = require("@react-pdf/renderer");
const { InvoicePdfTemplate } = require(process.argv[1]);
const at = new Date("2026-11-01T00:00:00.000Z");
const invoice = {
  id: "inv-1", invoiceNumber: "INV-4001", status: "SENT", issueDate: at, dueDate: at, createdAt: at,
  paymentTermsLabel: "Net 30", subtotal: 50, taxAmount: 0, discount: 0, shippingFee: 0, total: 50,
  customer: { businessName: "Acme Buyer", addresses: [] }, items: [], payments: [], order: null,
  tenantZone: "UTC", generatedAt: at, footerText: JSON.parse(process.argv[2]), ...JSON.parse(process.argv[3]),
};
renderToBuffer(React.createElement(InvoicePdfTemplate, { invoice })).then((buf) => {
  console.log(JSON.stringify({ bytes: buf.length, header: buf.subarray(0, 5).toString("latin1") }));
});
`;

function renderWith(footerText: string, over: object) {
  const run = spawnSync(
    process.execPath,
    [
      "-r",
      "ts-node/register",
      "-e",
      CHILD,
      path.join(__dirname, "invoice-pdf-template.tsx"),
      JSON.stringify(footerText),
      JSON.stringify(over),
    ],
    {
      cwd: API_DIR,
      env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1" },
      timeout: CHILD_TIMEOUT_MS,
      killSignal: "SIGKILL",
      encoding: "utf8",
    },
  );
  const timedOut = run.error !== undefined && /ETIMEDOUT/.test(String(run.error));
  return { timedOut, status: run.status, out: run.stdout, err: run.stderr };
}

function expectRendered(footerText: string, over: object = {}) {
  const r = renderWith(footerText, over);
  expect({ timedOut: r.timedOut, status: r.status, err: r.err }).toEqual({
    timedOut: false,
    status: 0,
    err: "",
  });
  const printed = JSON.parse(r.out.trim().split("\n").pop() as string);
  expect(printed.header).toBe("%PDF-");
  expect(printed.bytes).toBeGreaterThan(1000);
}

describe("invoice PDF footer worst case: renders, never hangs", () => {
  it(
    "a footer at the line cap renders",
    () => {
      expectRendered(Array.from({ length: INVOICE_FOOTER_MAX_LINES }, () => "a").join("\n"));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a footer over the line cap (250 lines in 499 characters) is clamped and renders",
    () => {
      const text = `${"x\n".repeat(INVOICE_FOOTER_TEXT_MAX / 2 - 1)}x`; // 499 characters, 250 lines
      expect(text.length).toBeLessThanOrEqual(INVOICE_FOOTER_TEXT_MAX);
      expectRendered(text);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "500 wide capitals (the most lines a single line can wrap to) render",
    () => {
      expectRendered("W".repeat(INVOICE_FOOTER_TEXT_MAX));
    },
    TEST_TIMEOUT_MS,
  );
});

describe("W-3415: an invoice with a shipping fee and no lines", () => {
  it(
    "renders",
    () => {
      expectRendered("", { subtotal: 0, shippingFee: 10, total: 10 });
    },
    TEST_TIMEOUT_MS,
  );
});
