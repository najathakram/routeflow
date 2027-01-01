import { fireEvent, waitFor, within } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { InvoiceRevisionHistory } from "./InvoiceRevisionHistory";

let mockRevisions: unknown[] = [];
let mockInvoice: Record<string, unknown> | undefined;
let mockProducts: Record<string, unknown> = {};
const mockIds = jest.fn();
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceRevisions: () => ({ data: mockRevisions }),
}));
jest.mock("@/lib/api/invoices", () => ({ useInvoice: () => ({ data: mockInvoice }) }));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: (ids: string[]) => {
    mockIds(ids);
    return { data: [], isLoading: false, isError: false, ...mockProducts };
  },
}));

const line = (over = {}) => ({
  id: "l1",
  productId: "p1",
  description: "Acme Cola",
  notes: null,
  qty: 3,
  boxes: null,
  pieces: null,
  unitPrice: 11,
  discount: 0,
  subtotal: 33,
  ...over,
});
const figures = (total: number, over = {}) => ({
  lines: [line()],
  discount: 0,
  shippingFee: 0,
  taxAmount: 0,
  total,
  dueDate: null,
  paid: null,
  paymentTermsLabel: null,
  terms: null,
  referenceNumber: null,
  subject: null,
  notes: null,
  ...over,
});
type Figures = ReturnType<typeof figures> | null;
const entry = (number: number, before: Figures, after: Figures, over = {}) => ({
  number,
  at: `2026-12-0${number}T10:00:00Z`,
  byUserId: "u1",
  byName: "Ann",
  source: "invoice-edit",
  reason: null,
  totalBefore: before?.total ?? 1,
  totalAfter: after?.total ?? 2,
  moneyEdit: true,
  before,
  after,
  ...over,
});
const when = (n: number) => new Date(`2026-12-0${n}T10:00:00Z`).toLocaleString();

const show = () => {
  renderWithProviders(<InvoiceRevisionHistory invoiceId="i1" count={1} />);
  fireEvent.click(screen.getByRole("button", { name: /Revision history/ }));
};
const openVersion = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name: `Open ${name}` }));
  return screen.getByRole("dialog");
};
/** The first version's window, for an invoice whose first version held exactly this line or these figures. */
const openFirst = (over: object) => {
  mockRevisions = [entry(1, figures(100, over), figures(90))];
  show();
  return openVersion("first version");
};

beforeEach(() => {
  mockInvoice = { invoiceNumber: "INV-7", total: "90.00", customer: { businessName: "Acme Deli" } };
  mockProducts = {};
  mockIds.mockClear();
});

describe("an invoice's earlier versions (W-3738): each entry opens its own stored figures", () => {
  beforeEach(() => {
    mockRevisions = [
      entry(1, figures(100), figures(95)),
      entry(2, figures(95), figures(95, { notes: "Back door" }), { moneyEdit: false }),
      entry(3, figures(95), figures(90)),
    ];
  });

  it("first version: before of revision 1", () => {
    show();
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("First version");
    const w = openVersion("first version");
    expect(w).toHaveTextContent("Saved version of invoice INV-7");
    expect(w).toHaveTextContent(`First version, before the change of ${when(1)}`);
    expect(w).toHaveTextContent("Total$100.00");
    expect(w).toHaveTextContent("Customer now: Acme Deli");
    expect(w).toHaveTextContent("The address was not kept with this version.");
  });

  it("a middle, figure-free save: its own after", () => {
    show();
    const w = openVersion("revision 2");
    expect(w).toHaveTextContent(`Revision 2, as saved on ${when(2)}`);
    expect(w).toHaveTextContent("Back door");
  });

  // A terms edit, a draft edit and a void leave no revision, so the last one never claims to be the invoice as it is.
  it.each([
    ["nothing changed since", {}, false],
    ["same total, another due date", { dueDate: "2027-01-14T00:00:00.000Z" }, false],
    ["same total, another line", { items: [{ id: "l1", productId: "p9" }] }, false],
    ["another total", { total: "80.00" }, false],
    ["void", { status: "VOID" }, true],
  ])("the last one, %s: the last saved version, on screen and on paper", (_name, now, isVoid) => {
    mockInvoice = { ...mockInvoice, ...now };
    show();
    const w = openVersion("revision 3");
    expect(w).toHaveTextContent(`Last saved version, as saved on ${when(3)}`);
    expect(w).toHaveTextContent("Total$90.00");
    expect(w).toHaveTextContent("A saved earlier version, not the invoice itself");
    expect(w).not.toHaveTextContent(/version now|stood until/);
    expect(!!within(w).queryByText("This invoice is Void")).toBe(isVoid);
  });

  it("a row with lines and no total has no Open, never $0.00", () => {
    const old = { lines: [line()], discount: 0 } as unknown as Figures;
    mockRevisions = [entry(1, old, old, { totalBefore: 100, totalAfter: 90 })];
    show();
    expect(screen.queryAllByRole("button", { name: /^Open / })).toHaveLength(0);
    expect(screen.getByText(/Total 100\.00 → 90\.00/)).toBeInTheDocument();
  });

  it("an old row with no figures has no Open and says why", () => {
    mockRevisions = [entry(1, null, null), entry(2, figures(95), figures(90))];
    show();
    expect(screen.getAllByText("Only the totals were kept for this one.")).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(1);
  });
});

describe("the customer and addresses of that day (W-3914)", () => {
  const OFFICE = { line1: "5 Office Ave", line2: null, city: "Austin", state: "TX", zip: "78702" };
  const DOCK = { line1: "9 Dock Rd", line2: "Gate 2", city: "Waco", state: "TX", zip: "76701" };
  const OLD = "The address was not kept with this version.";
  const open = (billedTo: object, name = "first version") => {
    mockRevisions = [entry(1, figures(100), figures(90), { billedTo })];
    show();
    return openVersion(name);
  };

  it.each(["first version", "revision 1"])("%s: its name and both addresses", (name) => {
    const w = open({ name: "Acme Deli", billTo: OFFICE, shipTo: DOCK }, name);
    const bill = within(w).getByText("Bill to: 5 Office Ave, Austin, TX 78702");
    expect(bill.parentElement).toHaveClass("break-words"); // a long address wraps on a phone
    expect(within(w).getByText("Ship to: 9 Dock Rd, Gate 2, Waco, TX 76701")).toBeVisible();
    expect(within(w).getByText("Acme Deli")).toBeVisible();
    expect(w).not.toHaveTextContent(/Customer now|No address/);
    expect(w).not.toHaveTextContent(OLD);
  });

  it.each([
    ["the same ship-to", { ...OFFICE }],
    ["no ship-to", null],
  ])("%s: one address", (_name, shipTo) => {
    const w = open({ name: "Acme Deli", billTo: OFFICE, shipTo });
    expect(w).toHaveTextContent("Bill to: 5 Office Ave, Austin, TX 78702");
    expect(w).not.toHaveTextContent("Ship to");
  });

  it("two versions with two addresses: each window shows its own", () => {
    const at = (billTo: object) => ({ billedTo: { name: "Acme Deli", billTo, shipTo: null } });
    mockRevisions = [
      entry(1, figures(100), figures(95), at(OFFICE)),
      entry(2, figures(95), figures(90), at(DOCK)),
    ];
    show();
    for (const [name, own, other] of [
      ["first version", "5 Office Ave", "9 Dock Rd"],
      ["revision 1", "5 Office Ave", "9 Dock Rd"],
      ["revision 2", "9 Dock Rd", "5 Office Ave"],
    ]) {
      const w = openVersion(name);
      expect(w).toHaveTextContent(`Bill to: ${own}`);
      expect(w).not.toHaveTextContent(other);
      fireEvent.click(within(w).getByRole("button", { name: /close/i }));
    }
  });

  it("no address that day says so", () => {
    const w = open({ name: "Acme Deli", billTo: null, shipTo: null });
    expect(w).toHaveTextContent("No address on this invoice that day.");
    expect(w).not.toHaveTextContent(OLD);
  });

  it("a customer renamed since: that day's name, and the name now", () => {
    const w = open({ name: "Acme Corner", billTo: OFFICE, shipTo: null });
    expect(within(w).getByText("Acme Corner")).toBeVisible();
    expect(within(w).getByText("Customer now: Acme Deli")).toBeVisible();
  });
});

describe("a line prints what was stored (W-3738)", () => {
  it.each([
    ["a description", {}, ["Acme Cola", "3 × $11.00", "$33.00"]],
    [
      "boxes and pieces",
      { boxes: 2, pieces: 3, qty: 27, unitPrice: 12, subtotal: 27 },
      ["2 boxes + 3 pcs × $12.00 per box", "$27.00"],
    ],
    ["a line discount", { discount: 4, subtotal: 29 }, ["Discount -$4.00", "$29.00"]],
    ["a return or credit", { qty: -2, subtotal: -22 }, ["-2 × $11.00", "-$22.00"]],
    ["no product", { productId: null, description: "Bottle deposit" }, ["Bottle deposit"]],
    ["a note", { notes: "Keep cold" }, ["Keep cold"]],
  ])("%s", (_name, over, texts) => {
    const w = openFirst({ lines: [line(over)] });
    for (const t of texts) expect(w).toHaveTextContent(t);
  });

  it("no description: the product's name, read for those lines only", () => {
    mockProducts = { data: [{ id: "p2", name: "Lime", parent: { name: "Acme Soda" } }] };
    const w = openFirst({
      lines: [line(), line({ id: "l2", productId: "p2", description: null })],
    });
    expect(w).toHaveTextContent("Acme Soda - Lime");
    expect(mockIds).toHaveBeenLastCalledWith(["p2"]);
  });

  it.each([
    ["the product is gone", {}, "Product removed"],
    ["still reading", { isLoading: true }, "Name not loaded"],
    ["the read failed", { isError: true }, "Name not loaded"],
  ])("no description, %s", (_name, products, text) => {
    mockProducts = products;
    expect(openFirst({ lines: [line({ description: null })] })).toHaveTextContent(text);
  });
});

describe("the money and terms are the stored ones (W-3738)", () => {
  it("shows every stored figure, even where they do not add up", () => {
    const w = openFirst({
      discount: 5,
      shippingFee: 7,
      taxAmount: 3,
      paid: 20,
      dueDate: "2026-12-15T00:00:00.000Z",
      paymentTermsLabel: "Net 15",
      terms: "No returns",
      notes: "Thank you",
    });
    for (const t of [
      "Discount-$5.00",
      "Shipping$7.00",
      "Tax and charges$3.00",
      "Total$100.00",
      "Paid at the time$20.00",
      "DueDec 15, 2026",
      "Payment termsNet 15",
      "TermsNo returns",
      "NotesThank you",
    ])
      expect(w).toHaveTextContent(t);
  });

  it("leaves out what the version did not have, and an unknown paid amount", () => {
    const w = openFirst({});
    expect(w).not.toHaveTextContent(/Discount|Shipping|Tax|Paid|Due|erms|Notes/);
  });
});

describe("printing and closing (W-3738)", () => {
  it("prints this window alone, marked as not the current invoice", async () => {
    const print = jest.spyOn(window, "print").mockImplementation(() => {});
    const w = openFirst({});
    expect(document.body).toHaveClass("z-report-open");
    expect(w).toHaveClass("z-report-print-root");
    expect(within(w).getByText("A saved earlier version, not the invoice itself")).toHaveClass(
      "hidden",
      "print:block",
    );
    fireEvent.click(within(w).getByRole("button", { name: "Print" }));
    expect(print).toHaveBeenCalledTimes(1);
    print.mockRestore();

    fireEvent.keyDown(w, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body).not.toHaveClass("z-report-open");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Open first version" })).toHaveFocus(),
    );
  });
});
