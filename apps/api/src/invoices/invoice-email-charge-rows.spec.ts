import { roundMoney } from "@routeflow/pricing";
import { EmailService } from "../email/email.service";
import { buildInvoiceEmailPayload, buildReminderEmailPayload } from "./invoice-email-payload";

/** W-3270: the lines of the invoice email add up to its total, in the HTML and in the plain text. */
const service = () =>
  new EmailService(
    { get: () => undefined } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  ) as any;

const CTX = {
  recipientEmail: "buyer@acme.test",
  pdfUrl: undefined,
  attachment: undefined,
  hideOriginalPrice: false,
};
const invoice = (over: Record<string, unknown> = {}, levy = 0) => ({
  id: "inv-1",
  invoiceNumber: "INV-1001",
  customer: { businessName: "Acme Market" },
  issueDate: new Date("2026-09-01T12:00:00Z"),
  dueDate: new Date("2026-09-30T12:00:00Z"),
  subtotal: 100,
  taxAmount: levy,
  discount: 0,
  shippingFee: 0,
  total: 100 + levy,
  payments: [] as unknown[],
  items: [
    {
      description: "Sample Cola",
      qty: 10,
      unitPrice: 10,
      subtotal: 100,
      categoryTaxAmount: levy,
      trackedCategory: levy ? { id: "c1", name: "CRV", taxType: "DEPOSIT_PER_CONTAINER" } : null,
    },
  ],
  ...over,
});
const paid = (amount: number) => [{ status: "PAID", method: "CASH", amount }];

const render = (inv: any, ctx: Record<string, unknown> = {}) =>
  service().buildInvoiceEmail(buildInvoiceEmailPayload(inv, { ...CTX, ...ctx }), "Acme Supply") as {
    html: string;
    text: string;
  };
/** The "label: $amount" totals lines of the plain text (they follow the "Items:" count). */
const totals = (text: string) =>
  [...text.split(/^Items: .*$/m)[1].matchAll(/^(.+): (-?)\$([\d.]+)$/gm)].map(
    (m) => [m[1], Number(m[2] + m[3])] as [string, number],
  );

describe("W-3270 the invoice email adds up", () => {
  it.each([
    ["tax only", { taxAmount: 8, total: 108 }, 0, [["Tax", 8]]],
    ["discount only", { discount: 5, total: 95 }, 0, [["Discount", -5]]],
    [
      "all of them",
      { taxAmount: 10, discount: 5, shippingFee: 7.5, total: 112.5 },
      2,
      [
        ["Tax", 8],
        ["CRV deposit", 2],
        ["Discount", -5],
        ["Shipping", 7.5],
      ],
    ],
  ])("%s", (_name, over, levy, rows) => {
    const inv = invoice(over, levy);
    const out = render(inv);
    const got = totals(out.text).filter(([label]) => label !== "Balance Due");
    expect(got).toEqual(rows);
    expect(roundMoney(100 + got.reduce((sum, [, amount]) => sum + amount, 0))).toBe(inv.total);
    for (const [label, amount] of got) {
      expect(out.html).toContain(`>${label}</td>`);
      expect(out.html).toContain(`>${amount < 0 ? "-" : ""}$${Math.abs(amount).toFixed(2)}</td>`);
    }
  });

  it("names two levies in the order the lines print, as the PDF does", () => {
    const line = (position: number, name: string) => ({
      position,
      description: name,
      qty: 1,
      unitPrice: 50,
      subtotal: 50,
      categoryTaxAmount: 1,
      trackedCategory: { id: name, name, taxType: "DEPOSIT_PER_CONTAINER" },
    });
    const items = [line(1, "Glass"), line(0, "CRV")]; // stored the other way round
    const out = render(invoice({ items, taxAmount: 2, total: 102 }));
    expect(totals(out.text).map(([label]) => label)).toEqual([
      "CRV deposit",
      "Glass deposit",
      "Balance Due",
    ]);
  });

  it("a partly paid invoice: products + rows - paid = balance", () => {
    const out = render(invoice({ taxAmount: 8, total: 108, payments: paid(50) }));
    expect(totals(out.text)).toEqual([
      ["Tax", 8],
      ["Amount Paid", 50],
      ["Balance Due", 58],
    ]);
    expect(out.html.indexOf(">Tax</td>")).toBeLessThan(out.html.indexOf(">Amount Paid</td>"));
  });

  it("keeps the rows above Total when the business hides Balance Due", () => {
    const out = render(invoice({ taxAmount: 8, total: 108 }), { hideBalanceDue: true });
    expect(totals(out.text)).toEqual([
      ["Tax", 8],
      ["Total", 108],
    ]);
    expect(out.html.indexOf(">Tax</td>")).toBeLessThan(out.html.indexOf(">Total</td>\n"));
  });

  it("a partly paid payment reminder adds up for its reader, in HTML and plain text", () => {
    const inv = invoice(
      { taxAmount: 10, discount: 5, shippingFee: 7.5, total: 112.5, payments: paid(50) },
      2,
    );
    const payload = buildReminderEmailPayload(inv, CTX);
    const out = service().buildInvoiceEmail(payload, "Acme Supply");
    const rows = [
      ["Tax", 8, "$8.00"],
      ["CRV deposit", 2, "$2.00"],
      ["Discount", -5, "-$5.00"],
      ["Shipping", 7.5, "$7.50"],
      ["Amount Paid", 50, "$50.00"],
      ["Balance Due", 62.5, "$62.50"],
    ] as const;
    expect(totals(out.text)).toEqual(rows.map(([label, amount]) => [label, amount]));
    expect(roundMoney(100 + 8 + 2 - 5 + 7.5 - 50)).toBe(payload.balanceDue);
    let at = 0;
    for (const [label, , shown] of rows) {
      at = out.html.indexOf(`>${label}</td>`, at + 1);
      expect(at).toBeGreaterThan(0);
      expect(out.html.slice(at).split("</td>")[1].endsWith(`>${shown}`)).toBe(true);
    }
  });

  it("leaves a payment reminder with every extra at 0 without the rows", () => {
    const payload = buildReminderEmailPayload(invoice({ payments: paid(40) }), CTX);
    expect(payload).not.toHaveProperty("chargeRows");
  });

  it("is unchanged, byte for byte, when every extra is 0", () => {
    const payload = buildInvoiceEmailPayload(invoice(), CTX);
    expect(payload).not.toHaveProperty("chargeRows");
    expect(service().buildInvoiceEmail({ ...payload, chargeRows: [] }, "Acme Supply")).toEqual(
      service().buildInvoiceEmail(payload, "Acme Supply"),
    );
  });
});
