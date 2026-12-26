import { act, fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { RecordInlineReturnDialog } from "./RecordInlineReturnDialog";

/** W-2861: the picker asks for an invoice where the business works from invoices; the result reads the credit memo. */
let mockInvoiceFirst = false;
let mockMemo: Record<string, unknown> | undefined;
jest.mock("@/lib/invoice-first-business", () => ({
  useInvoiceFirstBusiness: () => mockInvoiceFirst,
}));
jest.mock("@/lib/api/orders", () => ({
  useOrder: () => ({ data: undefined }),
  useOrders: () => ({
    data: { data: [{ id: "order-1", orderNumber: "1001", status: "DELIVERED" }] },
  }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: () => ({
    data: {
      data: [
        {
          invoiceNumber: "INV-7",
          orderId: "order-1",
          status: "SENT",
          issueDate: "2026-10-02T00:00:00.000Z",
          total: 45,
        },
      ],
    },
  }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: () => ({ data: mockMemo, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: { data: [] } }) }));
jest.mock("./RefundSlipAction", () => ({ RefundSlipAction: () => null }));
let mockSection: { onStateChange: (s: unknown) => void; waitingFor?: string } | undefined;
jest.mock("./InlineReturnSection", () => ({
  InlineReturnSection: (p: {
    onStateChange: (s: unknown) => void;
    waitingFor?: string;
    renderQuoteActions: () => React.ReactNode;
  }) => {
    mockSection = p;
    return <div>{p.renderQuoteActions()}</div>;
  },
}));
const captureMutate = jest.fn();
jest.mock("@/lib/api/inline-returns", () => ({
  useInlineReturnQuote: () => ({ mutate: jest.fn(), isPending: false }),
  useCaptureInlineReturn: () => ({ mutate: captureMutate, isPending: false }),
  refundReturn: jest.fn(),
  storeCreditInstead: jest.fn(),
}));

const open = () =>
  renderWithProviders(<RecordInlineReturnDialog open onClose={jest.fn()} customerId="c1" />);

beforeEach(() => {
  jest.clearAllMocks();
  mockInvoiceFirst = false;
  mockMemo = undefined;
});

describe("the picker (W-2861)", () => {
  it("invoice first: asks which invoice", () => {
    mockInvoiceFirst = true;
    open();
    expect(screen.getByLabelText("Which invoice?")).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "INV-7 · Oct 2, 2026 · $45.00" }),
    ).toBeInTheDocument();
    expect(mockSection?.waitingFor).toBe("Choose which invoice this credit applies to.");
  });

  it("elsewhere: asks which order, and names its invoice", () => {
    open();
    expect(screen.getByLabelText("Which order should this credit apply to?")).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Order #1001 · INV-7 · Oct 2, 2026" }),
    ).toBeInTheDocument();
  });
});

describe("the result line (W-2861)", () => {
  // W-3184: the line comes from the save's own answer
  async function record(creditLine: unknown) {
    open();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "order-1" } });
    act(() =>
      mockSection!.onStateChange({
        lines: [],
        quote: { total: 25 },
        quoteStatus: "ready",
        captureReason: "DAMAGED",
        problem: null,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /take back items/i }));
    act(() =>
      captureMutate.mock.calls[0][1].onSuccess({
        id: "ret-1",
        orderId: "order-1",
        creditNoteId: "cn-1",
        creditLine,
        refundAmount: "25.00",
        items: [],
      }),
    );
  }

  it("says what came off invoices, and store credit only for what is left", async () => {
    await record({ used: 20, left: 5, on: [] });
    expect(screen.getByRole("status")).toHaveTextContent(
      "$20.00 came off invoices. $5.00 given as store credit.",
    );
  });

  it("all of it came off invoices: no store credit is claimed", async () => {
    await record({ used: 25, left: 0, on: [] });
    expect(screen.getByRole("status")).toHaveTextContent(/^\$25\.00 came off invoices\.$/);
  });

  it("nothing came off: store credit, as before", async () => {
    await record({ used: 0, left: 25, on: [] });
    expect(screen.getByRole("status")).toHaveTextContent("$25.00 given as store credit.");
  });

  it("the save could not read it: credited, never store credit by guess", async () => {
    await record(undefined);
    expect(screen.getByRole("status")).toHaveTextContent(/^\$25\.00 credited\.$/);
  });
});
