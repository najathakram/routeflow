import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import {
  postWithPreview,
  previewOf,
  type FakeOpenInvoice,
} from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-1503 A5 (= M1-09 + M1-11): the customer payment form draws the server's plan (POST /invoices/payments/preview)
 * instead of sorting and filling on the screen. A typed amount is a pin ("Set by you") and the rest refills; each
 * row shows what is left after; the save sends the balance the person saw as `seenBalance`; a 409 that carries a
 * fresh plan redraws the table in place and keeps what was typed. A person without SPLIT_PAYMENT_BY_HAND sees the
 * amounts as plain text.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
let mockOpen: FakeOpenInvoice[] = [];
const mockRecord = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const inv = (id: string, n: string, issued: string, balanceDue: number): FakeOpenInvoice => ({
  id,
  invoiceNumber: n,
  issueDate: `${issued}T00:00:00.000Z`,
  balanceDue,
});
const recorded = { data: { payments: [{ id: "p1" }], paymentGroupId: "g1", excess: 0 } };
const rowOf = (n: string) => screen.getByRole("row", { name: new RegExp(n) });
const applyOf = (n: string) =>
  (within(rowOf(n)).queryByRole("spinbutton") as HTMLInputElement | null)?.value;
const previewBodies = () =>
  mockPost.mock.calls.filter((c) => c[0] === "/invoices/payments/preview").map((c) => c[1]);
const recordBodies = () => mockRecord.mock.calls.map((c) => c[1]);
const typeTotal = (v: string) =>
  fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: v } });

beforeEach(() => {
  jest.clearAllMocks();
  clearPaymentKeyRegistry();
  mockDenied = [];
  mockOpen = [
    inv("a", "INV-A", "2026-08-01", 100),
    inv("b", "INV-B", "2026-09-01", 250),
    inv("c", "INV-C", "2026-10-01", 80),
  ];
  mockRecord.mockResolvedValue(recorded);
  mockPost.mockImplementation(postWithPreview(() => mockOpen, mockRecord));
});

describe("CustomerRecordPaymentModal on the payment preview (W-1503 A5)", () => {
  it("the table is the server's plan, oldest first, with what is left after", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    typeTotal("150");
    await waitFor(() => expect(applyOf("INV-B")).toBe("50"));
    expect(previewBodies().at(-1)).toMatchObject({ customerId: "c1", totalAmount: 150 });
    expect(applyOf("INV-A")).toBe("100");
    expect(within(rowOf("INV-A")).getByText("$0.00")).toBeInTheDocument();
    expect(within(rowOf("INV-B")).getByText("$200.00")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /left after/i })).toBeInTheDocument();
  });

  it("a typed amount is kept as Set by you and the rest refills oldest first", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    typeTotal("150");
    await waitFor(() => expect(applyOf("INV-B")).toBe("50"));
    fireEvent.change(within(rowOf("INV-C")).getByRole("spinbutton"), { target: { value: "30" } });
    await waitFor(() => expect(applyOf("INV-B")).toBe("20"));
    expect(previewBodies().at(-1)).toMatchObject({
      pinned: [{ invoiceId: "c", amount: 30 }],
      fillRest: true,
    });
    expect(applyOf("INV-C")).toBe("30");
    expect(within(rowOf("INV-C")).getByText(/set by you/i)).toBeInTheDocument();
    expect(within(rowOf("INV-A")).queryByText(/set by you/i)).toBeNull();
  });

  it("the save sends each placed row with the balance shown as seenBalance, pins marked", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    typeTotal("150");
    await waitFor(() => expect(applyOf("INV-B")).toBe("50"));
    fireEvent.change(within(rowOf("INV-C")).getByRole("spinbutton"), { target: { value: "30" } });
    await waitFor(() => expect(applyOf("INV-B")).toBe("20"));
    fireEvent.click(screen.getByRole("button", { name: /save as paid/i }));
    await waitFor(() => expect(mockRecord).toHaveBeenCalledTimes(1));
    expect(recordBodies()[0].allocations).toEqual([
      { invoiceId: "a", amount: 100, seenBalance: 100 },
      { invoiceId: "b", amount: 20, seenBalance: 250 },
      { invoiceId: "c", amount: 30, seenBalance: 80, handSet: true },
    ]);
  });

  it.each(["ALLOCATION_BALANCE_CHANGED", "ALLOCATION_PLAN_CHANGED"])(
    "a 409 %s with a fresh plan redraws in place, keeps what was typed, and the next save sends the new balance",
    async (code) => {
      const onClose = jest.fn();
      renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={onClose} />);
      typeTotal("150");
      await waitFor(() => expect(applyOf("INV-B")).toBe("50"));
      fireEvent.change(within(rowOf("INV-C")).getByRole("spinbutton"), {
        target: { value: "30" },
      });
      await waitFor(() => expect(applyOf("INV-B")).toBe("20"));
      // Someone else paid 40 on INV-A in the meantime: the server refuses and sends the plan over the fresh balances.
      const fresh = [{ ...mockOpen[0], balanceDue: 60 }, mockOpen[1], mockOpen[2]];
      mockRecord.mockRejectedValueOnce({
        response: {
          status: 409,
          data: {
            code,
            changed: [{ invoiceId: "a", invoiceNumber: "INV-A", balance: 60 }],
            plan: previewOf(fresh, {
              totalAmount: 150,
              pinned: [{ invoiceId: "c", amount: 30 }],
            }),
          },
        },
      });
      fireEvent.click(screen.getByRole("button", { name: /save as paid/i }));
      await waitFor(() => expect(applyOf("INV-A")).toBe("60"));
      expect(onClose).not.toHaveBeenCalled();
      expect(applyOf("INV-B")).toBe("60");
      expect(applyOf("INV-C")).toBe("30");
      expect(within(rowOf("INV-C")).getByText(/set by you/i)).toBeInTheDocument();
      expect((screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement).value).toBe("150");
      mockOpen = fresh;
      fireEvent.click(screen.getByRole("button", { name: /save as paid/i }));
      await waitFor(() => expect(mockRecord).toHaveBeenCalledTimes(2));
      expect(recordBodies()[1].allocations[0]).toEqual({
        invoiceId: "a",
        amount: 60,
        seenBalance: 60,
      });
    },
  );

  it("switching off Spread the rest leaves the unpinned remainder as credit", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    typeTotal("150");
    await waitFor(() => expect(applyOf("INV-B")).toBe("50"));
    fireEvent.click(screen.getByRole("checkbox", { name: /spread the rest oldest first/i }));
    await waitFor(() => expect(applyOf("INV-A")).toBe(""));
    expect(previewBodies().at(-1)).toMatchObject({ fillRest: false });
    expect(screen.getByText(/Kept as credit/).parentElement).toHaveTextContent("$150.00");
  });

  it("without SPLIT_PAYMENT_BY_HAND the amounts are plain text and say why", async () => {
    mockDenied = ["FINANCE"];
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    typeTotal("150");
    await waitFor(() => expect(within(rowOf("INV-B")).getByText("$50.00")).toBeInTheDocument());
    expect(within(screen.getByRole("table")).queryAllByRole("spinbutton")).toHaveLength(0);
    expect(
      screen.getByText("Amounts follow oldest invoice first. Ask an admin to change this."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /spread the rest/i })).toBeNull();
  });

  it("a plan longer than one payment can list asks for two payments instead of saving", async () => {
    mockPost.mockImplementation(async (url: string, body: { totalAmount: number }) =>
      url === "/invoices/payments/preview"
        ? {
            data: {
              ...(previewOf(mockOpen, body) as object),
              truncated: true,
              placeable: 430,
            },
          }
        : mockRecord(url, body),
    );
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    typeTotal("500");
    await waitFor(() => expect(screen.getByText(/two payments/i)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /save as paid/i })).toBeDisabled();
  });
});
