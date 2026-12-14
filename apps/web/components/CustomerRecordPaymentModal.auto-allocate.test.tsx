import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-2134: Record payment spreads the amount received oldest first by itself, whatever the entry point. Two open
 * invoices (older 1110.00, newer 25080.00); a focus invoice is a starting suggestion, not a pin that outlives the amount.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
const mockPost = jest.fn();
const mockPreview = jest.fn();
const open = (id: string, n: string, issued: string, balanceDue: number) => ({
  id,
  invoiceNumber: n,
  status: "SENT",
  issueDate: `${issued}T00:00:00.000Z`,
  createdAt: `${issued}T00:00:00.000Z`,
  balanceDue,
});
let mockOpen = [
  open("old", "INV-1", "2026-08-01", 1110),
  open("new", "INV-2", "2026-09-01", 25080),
];
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/payments/preview"
        ? (mockPreview(url, ...a), previewRoute(() => mockOpen)(url, ...a))
        : mockPost(url, ...a),
  },
}));

const applyOf = (n: string) =>
  (
    within(screen.getByRole("row", { name: new RegExp(n) })).getByRole(
      "spinbutton",
    ) as HTMLInputElement
  ).value;
const typeTotal = (v: string) =>
  fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: v } });
const ui = (focus?: string) => (
  <CustomerRecordPaymentModal customerId="c1" focusInvoiceId={focus} onClose={jest.fn()} />
);

beforeEach(() => {
  jest.clearAllMocks();
  clearPaymentKeyRegistry();
  mockOpen = [open("old", "INV-1", "2026-08-01", 1110), open("new", "INV-2", "2026-09-01", 25080)];
});

describe("W-2134 auto allocate oldest first", () => {
  it.each([
    ["500", "500", "", null],
    ["1110", "1110", "", null],
    ["5000", "1110", "3890", null],
    ["26190", "1110", "25080", null],
    ["30000", "1110", "25080", "$3,810.00"],
  ])("received %s fills %s then %s, credit %s", async (received, a, b, credit) => {
    renderWithProviders(ui());
    typeTotal(received);
    await waitFor(() => expect(applyOf("INV-1")).toBe(a));
    expect(applyOf("INV-2")).toBe(b);
    if (credit) expect(screen.getByText(credit)).toBeInTheDocument();
    else expect(screen.queryByText(/kept as credit/i)).toBeNull();
  });

  it("changing the amount after auto recalculates", async () => {
    renderWithProviders(ui());
    typeTotal("5000");
    await waitFor(() => expect(applyOf("INV-2")).toBe("3890"));
    typeTotal("500");
    await waitFor(() => expect(applyOf("INV-1")).toBe("500"));
    expect(applyOf("INV-2")).toBe("");
  });

  it.each(["old", "new"])(
    "a focus invoice (%s) is only the starting amount: a new amount spreads oldest first",
    async (focus) => {
      renderWithProviders(ui(focus));
      await waitFor(() =>
        expect((screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement).value).not.toBe(""),
      );
      typeTotal("500");
      await waitFor(() => expect(applyOf("INV-1")).toBe("500"));
      expect(applyOf("INV-2")).toBe("");
      typeTotal("26190");
      await waitFor(() => expect(applyOf("INV-2")).toBe("25080"));
      expect(applyOf("INV-1")).toBe("1110");
      expect(screen.queryByText(/add up to more/i)).toBeNull();
    },
  );

  it("a hand edit is kept and the rest is filled from what is left", async () => {
    renderWithProviders(ui());
    typeTotal("5000");
    await waitFor(() => expect(applyOf("INV-2")).toBe("3890"));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Apply to INV-2" }), {
      target: { value: "1000" },
    });
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
    expect(applyOf("INV-2")).toBe("1000");
    await waitFor(() => expect(screen.getByText(/2,890\.00/)).toBeInTheDocument());
  });

  it("clearing a field and typing 500 key by key keeps what is typed; the rest spreads oldest first", async () => {
    renderWithProviders(ui());
    typeTotal("5000");
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
    const field = () => screen.getByRole("spinbutton", { name: "Apply to INV-1" });
    fireEvent.change(field(), { target: { value: "" } });
    await new Promise((r) => setTimeout(r, 400)); // past the preview debounce: the field must stay empty
    expect(applyOf("INV-1")).toBe("");
    for (const v of ["5", "50", "500"]) fireEvent.change(field(), { target: { value: v } });
    await waitFor(() => expect(applyOf("INV-2")).toBe("4500"));
    expect(applyOf("INV-1")).toBe("500");
    expect(mockPreview.mock.calls.every((c) => c[1].pinned.every((p: any) => p.amount !== 0))).toBe(
      true,
    );
  });

  it("a half-typed value or an empty field is never sent as a zero pin", async () => {
    renderWithProviders(ui());
    typeTotal("1110");
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Apply to INV-1" }), {
      target: { value: "" },
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(mockPreview.mock.calls.at(-1)?.[1].pinned).toEqual([]);
  });

  it("leaving a field empty hands the row back to auto and drops Set by you", async () => {
    renderWithProviders(ui());
    typeTotal("1110");
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
    const field = screen.getByRole("spinbutton", { name: "Apply to INV-1" });
    fireEvent.change(field, { target: { value: "300" } });
    await waitFor(() => expect(screen.getByText(/set by you/i)).toBeInTheDocument());
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.blur(field);
    await waitFor(() => expect(screen.queryByText(/set by you/i)).toBeNull());
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
  });

  it("0 still pins an invoice at zero", async () => {
    renderWithProviders(ui());
    typeTotal("5000");
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
    const field = screen.getByRole("spinbutton", { name: "Apply to INV-1" });
    fireEvent.change(field, { target: { value: "0" } });
    fireEvent.blur(field);
    await waitFor(() => expect(applyOf("INV-2")).toBe("5000"));
    expect(applyOf("INV-1")).toBe("0");
  });

  it("auto off keeps the money as credit; on again spreads it", async () => {
    renderWithProviders(ui());
    typeTotal("5000");
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
    const box = screen.getByRole("checkbox", { name: /spread the rest oldest first/i });
    fireEvent.click(box);
    await waitFor(() => expect(applyOf("INV-1")).toBe(""));
    expect(screen.getAllByText("$5,000.00").length).toBeGreaterThan(0);
    fireEvent.click(box);
    await waitFor(() => expect(applyOf("INV-1")).toBe("1110"));
  });

  it("a partly paid invoice spreads by its open balance", async () => {
    mockOpen = [open("old", "INV-1", "2026-08-01", 400), open("new", "INV-2", "2026-09-01", 25080)];
    renderWithProviders(ui());
    typeTotal("1000");
    await waitFor(() => expect(applyOf("INV-1")).toBe("400"));
    expect(applyOf("INV-2")).toBe("600");
  });

  it("no open invoices: nothing to apply, all of it kept as credit", async () => {
    mockOpen = [];
    renderWithProviders(ui());
    typeTotal("500");
    expect(await screen.findByText(/no unpaid invoices/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText("$500.00").length).toBeGreaterThan(0));
  });

  it("the hint only promises auto-fill while the spread is on, and is gone with no open invoices", async () => {
    renderWithProviders(ui());
    typeTotal("500");
    await waitFor(() => expect(applyOf("INV-1")).toBe("500"));
    expect(screen.getByText(/clear a field to let it fill automatically/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /spread the rest oldest first/i }));
    await waitFor(() => expect(screen.queryByText(/clear a field to let it fill/i)).toBeNull());
    expect(screen.getByText(/type 0 to leave an invoice unpaid/i)).toBeInTheDocument();
  });

  it("no hint when there are no open invoices", async () => {
    mockOpen = [];
    renderWithProviders(ui());
    expect(await screen.findByText(/no unpaid invoices/i)).toBeInTheDocument();
    expect(screen.queryByText(/type 0 to leave/i)).toBeNull();
  });
});
