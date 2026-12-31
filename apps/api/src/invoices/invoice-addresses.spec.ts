import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { buildSlipPages } from "../orders/packing-slip-data";
import { SaveInvoiceAddressesDto } from "./dto/save-invoice-addresses.dto";
import { invoiceAddresses } from "./invoice-bill-to";
import { invoiceFingerprint, type FingerprintSource } from "./invoice-send-state";
import { pdfTexts, renderInvoicePdfTree } from "./testing/invoice-pdf-template-tree";

/** W-3703: one invoice, billed to one address and shipped to another. */
const at = (line1: string, over: object = {}) => ({
  line1,
  line2: null,
  city: "Austin",
  state: "TX",
  zip: "78701",
  isDefault: false,
  addressType: "BILLING",
  ...over,
});
const MAIN = at("1 Main St", { isDefault: true });
const DOCK = at("9 Dock Rd", { addressType: "SHIPPING" });
const STORED = { line1: "5 Stored Ave", line2: "Suite 4", city: "Waco", state: "TX", zip: "76701" };

describe("the one answer to an invoice's two addresses", () => {
  it.each([
    ["nothing stored, no customer address", {}, [], undefined, undefined],
    ["one customer address: it bills, no ship-to", {}, [MAIN], "1 Main St", undefined],
    ["the customer's shipping address is no ship-to of the invoice", {}, [DOCK, MAIN], "1 Main St", undefined],
    ["no default: the first", {}, [at("2 Elm"), at("3 Oak")], "2 Elm", undefined],
    ["bill-to stored only", { billTo: STORED }, [MAIN, DOCK], "5 Stored Ave", undefined],
    ["ship-to stored only", { shipTo: STORED }, [MAIN, DOCK], "1 Main St", "5 Stored Ave"],
    ["both stored", { billTo: STORED, shipTo: STORED }, [MAIN], "5 Stored Ave", "5 Stored Ave"],
    ["a stored value without a street is none", { shipTo: { name: "Acme" } }, [MAIN], "1 Main St", undefined],
  ])("%s", (_name, stored, addresses, billTo, shipTo) => {
    const got = invoiceAddresses({ ...stored, customer: { addresses } });
    expect([got.billTo?.line1, got.shipTo?.line1]).toEqual([billTo, shipTo]);
  }); // prettier-ignore
});

const source = (over: object = {}): FingerprintSource =>
  ({
    invoiceNumber: "INV-1001",
    issueDate: new Date("2026-10-01T12:00:00Z"),
    dueDate: new Date("2026-10-31T12:00:00Z"),
    subtotal: "100.00",
    total: "100.00",
    customer: { businessName: "Acme", contactName: "Pat", phone: "555-0100", addresses: [MAIN] },
    items: [{ description: "Widget", qty: "2", unitPrice: "50.00", subtotal: "100.00" }],
    payments: [],
    ...over,
  }) as FingerprintSource;

describe("the fingerprint", () => {
  // worked out on master before this change: an old invoice must not turn "changed since sent"
  const ON_MASTER = "v1:a40b9298d6f9e402334a4d283799196529243c94af2da06870c4e3e1b1042a62";
  it("an invoice with neither address stored hashes exactly as before", () => {
    expect(invoiceFingerprint(source())).toBe(ON_MASTER);
    expect(invoiceFingerprint(source({ billTo: null, shipTo: null }))).toBe(ON_MASTER);
  });
  it.each([{ billTo: STORED }, { shipTo: STORED }])("a stored address changes it: %j", (stored) => {
    expect(invoiceFingerprint(source(stored))).not.toBe(ON_MASTER);
  });
  it("a customer's later address change leaves an invoice with a stored one alone", () => {
    const moved = { customer: { ...source().customer, addresses: [at("77 New St")] } };
    const both = { billTo: STORED, shipTo: STORED };
    expect(invoiceFingerprint(source({ ...both, ...moved }))).toBe(
      invoiceFingerprint(source(both)),
    );
  });
});

describe("the PDF", () => {
  const tree = (over: object, addresses: object[] = [MAIN]) =>
    renderInvoicePdfTree({
      invoiceNumber: "INV-1",
      status: "SENT",
      createdAt: new Date("2026-11-01T12:00:00Z"),
      subtotal: 50,
      total: 50,
      taxAmount: 0,
      discount: 0,
      shippingFee: 0,
      items: [],
      payments: [],
      customer: { businessName: "Acme Buyer", addresses },
      ...over,
    });
  const printed = (over: object, addresses?: object[]) => pdfTexts(tree(over, addresses));
  it("prints both when they differ", () => {
    const all = printed({ shipTo: STORED });
    expect(all).toEqual(expect.arrayContaining(["Bill To", "1 Main St, Austin, TX 78701"]));
    expect(all).toEqual(
      expect.arrayContaining(["Ship To", "5 Stored Ave, Suite 4, Waco, TX 76701"]),
    );
  });
  it.each([
    ["nothing stored, whatever the customer's shipping address is today", {}, [MAIN, DOCK]],
    ["both stored, equal", { billTo: STORED, shipTo: { ...STORED } }, [MAIN]],
  ])("prints no Ship To: %s", (_name, over, addresses) => {
    const all = printed(over, addresses);
    expect(all).toContain("Bill To");
    expect(all).not.toContain("Ship To");
  });
  it("a long text without a space wraps, unmarked; other words as they always did", () => {
    const long = "9DockRd".repeat(40);
    const shown = tree({ shipTo: { ...STORED, line1: long } }).filter(
      (el) => typeof el.props?.children === "string" && /Austin|Waco/.test(el.props.children),
    );
    expect(shown).toHaveLength(2);
    for (const { props } of shown) {
      const wrap = props!.hyphenationCallback as (
        word: string,
        usual: (w: string) => string[],
      ) => Array<{ string: string; hyphen: null }>;
      const parts = wrap(long, () => [long]);
      expect(parts.map((p) => p.string).join("")).toBe(long);
      expect(parts.every((p) => p.string.length <= 16 && p.hyphen === null)).toBe(true);
      expect(wrap("Congress", (w) => [w, "usual"])).toEqual(["Congress", "usual"]);
    }
  });
});

describe("the packing slip of an invoice", () => {
  const slip = (over: object) =>
    buildSlipPages(
      [
        {
          kind: "invoice",
          invoice: {
            id: "i1",
            invoiceNumber: "INV-1",
            status: "SENT",
            customer: { businessName: "Acme", contactName: "Pat", addresses: [MAIN, DOCK] },
            order: null,
            items: [],
            ...over,
          } as never,
        },
      ],
      {},
    )[0].shipTo;
  it("goes to the invoice's ship-to, else to the customer's shipping address", () => {
    expect(slip({ shipTo: STORED })).toEqual([
      "Acme",
      "Pat",
      "5 Stored Ave",
      "Suite 4",
      "Waco, TX 76701",
    ]);
    expect(slip({ billTo: STORED })).toEqual(["Acme", "Pat", "9 Dock Rd", "Austin, TX 78701"]);
  });
  it.each([
    ["its one live invoice", [STORED], "5 Stored Ave"],
    ["two that agree", [STORED, { ...STORED }], "5 Stored Ave"],
    ["two that differ: the customer's", [STORED, at("3 Elm")], "9 Dock Rd"],
    ["two, one with none: the customer's", [STORED, null], "9 Dock Rd"],
    ["none stored: the customer's", [null], "9 Dock Rd"],
    ["no invoice yet: the customer's", [], "9 Dock Rd"],
  ])("printed from the order it follows %s", (_name, stored, street) => {
    const customer = { businessName: "Acme", contactName: "Pat", addresses: [MAIN, DOCK] };
    const order = { id: "o1", customer, items: [], invoices: stored.map((shipTo) => ({ shipTo })) };
    expect(buildSlipPages([{ kind: "order", order: order as never }], {})[0].shipTo[2]).toBe(
      street,
    );
  });
});

describe("the save's body", () => {
  const check = (body: object) => {
    const dto = plainToInstance(SaveInvoiceAddressesDto, body);
    return { dto, errors: validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }) };
  };
  it("takes a saved address that lacks its city, and trims", () => {
    const { dto, errors } = check({ shipTo: { line1: " 9 Dock Rd ", city: null, state: "", zip: "" } }); // prettier-ignore
    expect(errors).toEqual([]);
    expect(dto.shipTo).toMatchObject({ line1: "9 Dock Rd", city: "" });
  });
  it("takes none, to clear one", () => {
    expect(check({ shipTo: null })).toMatchObject({ dto: { shipTo: null }, errors: [] });
  });
  it("needs a street", () => {
    expect(check({ shipTo: { ...STORED, line1: "  " } }).errors).toHaveLength(1);
  });
});
