import { atEditedPrices } from "./edited-price-quote";

/** W-3747: the invoice a quote reads, at prices typed and not saved. The save's own figures are pinned in the DB spec. */
describe("atEditedPrices", () => {
  const line = (over: object) => ({
    orderItemId: "a",
    qty: 24,
    boxes: 2,
    pieces: 0,
    unitsPerBox: 12,
    promoFreeUnits: null,
    unitPrice: 50,
    subtotal: 100,
    taxRate: 0.1,
    categoryTaxAmount: 0,
    ...over,
  });
  const invoice = (over: object, ...items: object[]) => ({
    orderId: "o1",
    status: "SENT",
    createdAt: new Date(),
    order: { createdAt: new Date() },
    discount: 0,
    shippingFee: 0,
    subtotal: 100,
    taxAmount: 10,
    items: items as any[],
    ...over,
  });
  const edited = {
    orderId: "o1",
    prices: new Map([["a", { unitPrice: 45, keepsFree: false }]]),
    draftsOnly: false,
    moved: new Map<string, number>(),
  };

  it("a boxed line is priced by the box, and the tax follows", () => {
    const now = atEditedPrices(invoice({}, line({})), edited, false);
    expect(now).toMatchObject({ subtotal: 90, taxAmount: 9, items: [{ subtotal: 90 }] });
  });

  it("a levy on the price moves with it, a levy per piece stays", () => {
    const levied = (categoryTaxType: string) =>
      line({
        trackedCategoryId: "c",
        categoryTaxType,
        categoryTaxRate: 0.05,
        categoryPriceIncludesTax: false,
        categoryTaxAmount: 5,
      });
    const of = (type: string) =>
      atEditedPrices(invoice({ taxAmount: 15 }, levied(type)), edited, false).items[0];
    expect(of("PERCENT_OF_SALE").categoryTaxAmount).toBe(4.5);
    expect(of("EXCISE_PER_UNIT").categoryTaxAmount).toBe(5);
  });

  it("an old invoice with its tax on the total alone keeps that tax, in step with the goods", () => {
    const old = invoice({}, line({ taxRate: 0 }));
    expect(atEditedPrices(old, edited, false)).toMatchObject({ subtotal: 90, taxAmount: 9 });
    expect(atEditedPrices(old, edited, true).taxAmount).toBe(0);
  });

  it("leaves alone what the save leaves alone", () => {
    const sent = invoice({}, line({}));
    expect(atEditedPrices(sent, { ...edited, draftsOnly: true }, false)).toBe(sent);
    expect(atEditedPrices(sent, undefined, false)).toBe(sent);
    const other = invoice({ orderId: "o2" }, line({}));
    expect(atEditedPrices(other, edited, false)).toBe(other);
    const draft = invoice({ status: "DRAFT" }, line({}));
    expect(atEditedPrices(draft, { ...edited, draftsOnly: true }, false).subtotal).toBe(90);
  });
});
