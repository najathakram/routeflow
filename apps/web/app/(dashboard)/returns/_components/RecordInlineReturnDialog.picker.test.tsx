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
  ...jest.requireActual("./InlineReturnSection"),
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
  async function record(memo: Record<string, unknown> | undefined, saved = {}) {
    mockMemo = memo;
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
        refundAmount: "25.00",
        items: [],
        ...saved,
      }),
    );
  }

  it("a credit memo made while the form was open (W-3008): the save's amount, and what was credited before", async () => {
    const memo = { amount: 20, amountUsed: 0, status: "ISSUED" };
    await record(memo, { refundAmount: "20.00", alreadyCredited: 5 }); // the form said 25.00
    expect(screen.getByRole("status")).toHaveTextContent("$20.00 given as store credit."); // not 25.00
    expect(screen.getByText("$5.00 was already credited, so it isn't given again.")).toBeVisible();
  });

  it("says what came off invoices, and store credit only for what is left", async () => {
    await record({ amount: 25, amountUsed: 20, status: "ISSUED" });
    expect(screen.getByRole("status")).toHaveTextContent(
      "$20.00 came off invoices. $5.00 given as store credit.",
    );
  });

  it("all of it came off invoices: no store credit is claimed", async () => {
    await record({ amount: 25, amountUsed: 25, status: "USED" });
    expect(screen.getByRole("status")).toHaveTextContent(/^\$25\.00 came off invoices\.$/);
  });

  it("nothing came off: store credit, as before", async () => {
    await record({ amount: 25, amountUsed: 0, status: "ISSUED" });
    expect(screen.getByRole("status")).toHaveTextContent("$25.00 given as store credit.");
    expect(screen.queryByText(/already credited/)).toBeNull();
  });
});
