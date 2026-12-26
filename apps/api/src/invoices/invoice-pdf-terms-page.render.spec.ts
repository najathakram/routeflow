/**
 * W-2875: an invoice that ends near the page bottom moves its terms box to the next page whole. Renders the real template
 * with the real renderer in a child process (it cannot load under Jest) and reads each page's text and position back.
 */
import { spawnSync } from "child_process";
import * as path from "path";

// invoice lengths that end just above the footer, with "Total by product" off and on
const ENDS = { off: [16, 17, 46, 47], on: [12, 13, 14, 43] };

// The child: argv = template path, the lengths as JSON. Prints [{ key, pages: [[text, y], ...][] }].
const CHILD = `
const React = require("react");
const { renderToBuffer } = require("@react-pdf/renderer");
const { InvoicePdfTemplate } = require(process.argv[1]);
const at = new Date("2026-11-01T00:00:00.000Z");
const render = async (pdfjs, n, list, terms) => {
  const items = Array.from({ length: n }, (_, i) => ({ id: "i" + i, description: "Item " + i, qty: 1, unitPrice: 1, subtotal: 1 }));
  const row = (k) => ({ key: "k" + k, name: "Acme " + k, lines: 2, headline: "4 pcs", detail: "1 box" });
  const invoice = {
    id: "inv-1", invoiceNumber: "INV-4001", status: "SENT", issueDate: at, dueDate: at, createdAt: at, subtotal: n,
    taxAmount: 0, discount: 0, shippingFee: 0, total: n, customer: { businessName: "Acme Buyer", addresses: [] }, items,
    payments: [], order: null, tenantZone: "UTC", generatedAt: at, terms,
    ...(list === "on" ? { productTotals: [0, 1, 2].map(row) } : {}),
  };
  const buf = await renderToBuffer(React.createElement(InvoicePdfTemplate, { invoice }));
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const text = await (await doc.getPage(p)).getTextContent();
    pages.push(text.items.filter((i) => i.str.trim()).map((i) => [i.str, i.transform[5]]));
  }
  return pages;
};
(async () => {
  const pdfjs = await import(require.resolve("pdfjs-dist/legacy/build/pdf.mjs"));
  const out = { short: [], long: [] };
  for (const [list, lengths] of Object.entries(JSON.parse(process.argv[2])))
    for (const n of lengths) out.short.push({ key: list + " " + n, pages: await render(pdfjs, n, list, "Net 30") });
  const clauses = Array.from({ length: 80 }, (_, i) => "Clause " + i + ".").join("\\n");
  out.long = await render(pdfjs, 20, "off", clauses);
  console.log(JSON.stringify(out));
})();
`;

type Page = Array<[string, number]>;
const FOOTER_TOP = 40;

describe("invoice PDF terms box at the page end (W-2875)", () => {
  let out: { short: Array<{ key: string; pages: Page[] }>; long: Page[] };

  beforeAll(() => {
    const template = path.join(__dirname, "invoice-pdf-template.tsx");
    const run = spawnSync(
      process.execPath,
      ["-r", "ts-node/register", "-e", CHILD, template, JSON.stringify(ENDS)],
      {
        cwd: path.join(__dirname, "..", ".."),
        env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1" },
        timeout: 90000,
        killSignal: "SIGKILL",
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    expect({ status: run.status, err: run.stderr }).toMatchObject({ status: 0 });
    out = JSON.parse(run.stdout.trim().split("\n").pop() as string);
  }, 100000);

  it("keeps the box whole, above the footer, at the bottom of its page", () => {
    const broken = out.short.filter(({ pages }) => {
      const find = (want: string) =>
        pages.flatMap((page, i) =>
          page.filter(([s]) => s.replace(/ /g, "") === want).map(([, y]) => ({ i, y })),
        );
      const [title] = find("TERMS&CONDITIONS");
      const [body] = find("Net30");
      // a box left near the top of a page has left its empty frame on the page before
      const whole = title.i === body.i && body.y > FOOTER_TOP && title.y < 200;
      const frameOnly = pages.some((page) => page.every(([, y]) => y < FOOTER_TOP));
      return !whole || frameOnly;
    });
    expect(broken.map((b) => b.key)).toEqual([]);
  });

  it("still prints a text longer than a page in full", () => {
    const printed = out.long.flat().filter(([s]) => s.startsWith("Clause "));
    expect(printed).toHaveLength(80);
    expect(printed.filter(([, y]) => y < FOOTER_TOP)).toEqual([]);
    expect(out.long.length).toBeGreaterThan(1);
  });
});
