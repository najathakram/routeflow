import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * units_v1 FAIL-CLOSED guard on the invoice edit form (B641). update() refuses a unit line on the draft of an order that
 * isn't edited as a sale, so the page must REFUSE VISIBLY — say why and what to do — and never offer a save.
 * W-3623: a draft with NO order is saved by the server and opens (page.unit-line-draft.test.tsx).
 */

const updateMutate = jest.fn();
const updateMutateAsync = jest.fn();
let mockInvoice: Record<string, unknown> | undefined;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({
    mutate: updateMutate,
    mutateAsync: updateMutateAsync,
    isPending: false,
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const packLine = {
  id: "li-1",
  productId: "p1",
  description: "Widget",
  qty: 48,
  boxes: 2,
  pieces: 0,
  unitsPerBox: 24,
  unitPrice: 42,
  subtotal: 84,
};
const caseLine = {
  id: "li-2",
  productId: "p1",
  description: "Widget",
  qty: 864,
  boxes: 3,
  pieces: 0,
  unitsPerBox: 288,
  unitLabel: "Case",
  unitPrice: 480,
  subtotal: 1440,
};
const draft = (items: unknown[]) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockInvoice = undefined;
});

describe("invoice edit page — the draft of an order holding a unit line", () => {
  it("refuses visibly: names the unit and what to do, offers a way back, and NO save", () => {
    mockInvoice = { ...draft([packLine, caseLine]), orderId: "o1" };
    renderWithProviders(<EditInvoicePage />);

    expect(screen.getByText(/sold by the Case and can.t be edited here yet/i)).toBeInTheDocument();
    expect(
      screen.getByText(/turn that line into a pack line and change its quantity/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/delete this draft and create it again/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /back to invoice/i })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
    );
    // no form at all: nothing to save, so nothing can convert the line
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(screen.queryByText("Line items")).toBeNull();
    expect(updateMutate).not.toHaveBeenCalled();
    expect(updateMutateAsync).not.toHaveBeenCalled();
  });

  it("names every distinct unit on the invoice", () => {
    const lines = [caseLine, { ...caseLine, id: "li-3", unitLabel: "Pallet" }];
    mockInvoice = { ...draft(lines), orderId: "o1" };
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText(/sold by the Case \/ Pallet/i)).toBeInTheDocument();
  });

  it("W-3623: with no order the same draft opens, and its 3 Cases go back as 3 Cases beside the 2 boxes", async () => {
    mockInvoice = draft([packLine, caseLine]);
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    const [pack, cases] = updateMutate.mock.calls[0][0].items;
    expect(pack).toMatchObject({ id: "li-1", qty: 48, boxes: 2, pieces: 0, unitPrice: 42 });
    expect(pack).not.toHaveProperty("unitLabel");
    expect(cases).toMatchObject({ id: "li-2", qty: 3, unitLabel: "Case", unitPrice: 480 });
    expect(cases).not.toHaveProperty("boxes");
  });
});

describe("invoice edit page — FLAG-OFF characterization: a pack-only draft edits exactly as before", () => {
  it("renders the edit form (Line items, Save changes) and no unit refusal", () => {
    mockInvoice = draft([packLine]);
    renderWithProviders(<EditInvoicePage />);

    expect(screen.getByText("Line items")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save changes/i })).toBeInTheDocument();
    expect(screen.queryByText(/can.t be edited here yet/i)).toBeNull();
  });

  it("a line with a blank/null unitLabel is a pack line, not a refusal", () => {
    mockInvoice = draft([
      { ...packLine, unitLabel: null },
      { ...packLine, id: "li-4", unitLabel: "" },
    ]);
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByRole("button", { name: /save changes/i })).toBeInTheDocument();
  });
});

/**
 * B788: a class-validator 400 carries `message` as a `string[]` when more than
 * one constraint fails at once. Handing that array straight to the toast's
 * `description` (typed `string`) renders every entry run together with no
 * separator, instead of one readable message.
 */
describe("invoice edit page — save-error toast (B788)", () => {
  const NOT_SAVED = "This wasn't saved. Check what you changed, then save again.";

  it("W-3624: an array validation message is never shown; the page's own sentence is", async () => {
    mockInvoice = draft([packLine]);
    updateMutate.mockImplementation(
      (_dto: unknown, handlers: { onError: (e: unknown) => void }) => {
        handlers.onError({
          response: {
            status: 400,
            data: { message: ["Description is required", "Qty must be positive"] },
          },
        });
      },
    );
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(screen.getByText(NOT_SAVED)).toBeInTheDocument();
    expect(screen.queryByText(/Description is required/)).toBeNull();
  });

  it("W-3624: a plain server message is never shown", async () => {
    mockInvoice = draft([packLine]);
    updateMutate.mockImplementation(
      (_dto: unknown, handlers: { onError: (e: unknown) => void }) => {
        handlers.onError({ response: { status: 409, data: { message: "raw server text" } } });
      },
    );
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(screen.getByText(NOT_SAVED)).toBeInTheDocument();
    expect(screen.queryByText("raw server text")).toBeNull();
  });

  it.each([
    [
      "This invoice has a line that isn't linked to your business, so it can't be edited safely. Contact support.",
      /Contact support\./,
    ],
    [
      "This customer's pricing tier is invalid (must be 1-5) — fix it on the customer first.",
      /Set it to 1 to 5 on the customer/,
    ],
    ["A mixed-pack line can only change by whole boxes.", /by whole boxes\./],
    [
      "Invoice discount ($50.00) cannot exceed subtotal ($35.00).",
      "Invoice discount ($50.00) cannot exceed subtotal ($35.00).",
    ],
    [
      "set the box and piece count for Acme Cola 12oz to edit it",
      "Enter the pieces per box for Acme Cola 12oz, then save again.",
    ],
    [
      ["items.0.qty must not be less than 0.001"],
      "Line 1: The quantity must not be less than 0.001.",
    ],
    [
      "The invoice changed while your edit was being applied — review it and try again.",
      /Review it, then save again\./,
    ],
  ])("W-3624: a refusal with its own way on keeps it: %s", async (message, shown) => {
    mockInvoice = draft([packLine]);
    updateMutate.mockImplementation(
      (_dto: unknown, handlers: { onError: (e: unknown) => void }) => {
        const text = String(message);
        const code = text.startsWith("The invoice changed")
          ? { code: "INVOICE_CHANGED_DURING_EDIT" }
          : text.startsWith("A mixed-pack line") && { code: "COMPOSED_LINE_EDIT" };
        handlers.onError({ response: { status: 409, data: { message, ...code } } });
      },
    );
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(screen.getByText(shown)).toBeInTheDocument();
  });

  it.each([
    [403, "Your account can't do this. Ask whoever manages your account for access."],
    [404, "That item no longer exists. Refresh and try again."],
  ])("W-3624: a %s says so, not the server's text", async (status, copy) => {
    mockInvoice = draft([packLine]);
    updateMutate.mockImplementation(
      (_dto: unknown, handlers: { onError: (e: unknown) => void }) => {
        handlers.onError({ response: { status, data: { message: "raw server text" } } });
      },
    );
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(screen.getByText(copy)).toBeInTheDocument();
  });

  it("F3: a coded DUPLICATE_LINE_ID shows the fixed sentence, never the server text", async () => {
    mockInvoice = draft([packLine]);
    updateMutate.mockImplementation(
      (_dto: unknown, handlers: { onError: (e: unknown) => void }) => {
        handlers.onError({
          response: {
            status: 400,
            data: { code: "DUPLICATE_LINE_ID", message: "raw server sentence" },
          },
        });
      },
    );
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(
      screen.getByText("A line appears twice. Refresh the page and try again."),
    ).toBeInTheDocument();
    expect(screen.queryByText("raw server sentence")).toBeNull();
  });

  it("falls back to the generic message when the server sends none", async () => {
    mockInvoice = draft([packLine]);
    updateMutate.mockImplementation(
      (_dto: unknown, handlers: { onError: (e: unknown) => void }) => {
        handlers.onError({ response: { status: 400, data: {} } });
      },
    );
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    expect(screen.getByText(NOT_SAVED)).toBeInTheDocument();
  });
});

/**
 * #2656 / SA-549: the NSF bounce-fee line is never taxed. The API refuses a rate > 0 on it
 * (NSF_LINE_UNTAXED), so the edit form locks that line's tax-rate input at 0 — and a legacy draft
 * whose NSF line was stored taxed loads (and therefore saves) at 0, healing on its next save.
 */
describe("invoice edit page — the NSF fee line's tax rate is locked at 0 (#2656)", () => {
  const goodsLine = {
    id: "li-g",
    productId: "p1",
    description: "Widget",
    qty: 1,
    unitPrice: 100,
    subtotal: 100,
    taxRate: 0.075,
  };
  const nsfLine = {
    id: "li-nsf",
    productId: null,
    description: "NSF fee — returned check #7",
    systemKind: "NSF_FEE",
    qty: 1,
    unitPrice: 25,
    subtotal: 25,
    taxRate: 0.08, // legacy: stored taxed
  };
  const findItems = (v: unknown): any[] | undefined => {
    if (Array.isArray(v) && v.some((x) => x && typeof x === "object" && "taxRate" in x)) return v;
    if (v && typeof v === "object")
      for (const x of Object.values(v)) {
        const f = findItems(x);
        if (f) return f;
      }
    return undefined;
  };

  it("disables the NSF line's rate input at 0; the goods line's stays editable at its rate", () => {
    mockInvoice = draft([goodsLine, nsfLine]);
    renderWithProviders(<EditInvoicePage />);
    const nsfInput = screen.getByRole("textbox", { name: /this line is never taxed/i });
    expect(nsfInput).toBeDisabled();
    expect((nsfInput as HTMLInputElement).value).toMatch(/^0(\.0*)?$/);
    const rateInputs = screen.getAllByPlaceholderText("8.25");
    const goodsInput = rateInputs.find((el) => el !== nsfInput)!;
    expect(goodsInput).not.toBeDisabled();
    expect((goodsInput as HTMLInputElement).value).toMatch(/^7\.5/);
  });

  it("a save sends taxRate 0 for the NSF line and the goods line's own rate", async () => {
    mockInvoice = draft([goodsLine, nsfLine]);
    renderWithProviders(<EditInvoicePage />);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    const call = updateMutate.mock.calls[0] ?? updateMutateAsync.mock.calls[0];
    const items = findItems(call?.[0]);
    expect(items).toBeDefined();
    const byId = Object.fromEntries(items!.map((i: any) => [i.id, i]));
    expect(byId["li-nsf"].taxRate).toBe(0);
    expect(byId["li-g"].taxRate).toBe(0.075);
  });
});
