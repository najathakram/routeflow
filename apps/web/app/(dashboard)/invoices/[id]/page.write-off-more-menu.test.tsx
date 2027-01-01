import * as React from "react";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { apiClient } from "@/lib/api-client";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { act, fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * SA-1050 PR-A: "Write off" leaves the Record payment dropdown for the invoice's More menu, behind the same gate
 * (an open invoice, not read-only). The confirm states the amount being written off, and quick reasons fill the
 * required text. W-3625: "Take write-off back" stands in its place on a written-off invoice.
 */
const mockWriteOff = jest.fn();
const mockTakeBack = jest.fn();
let mockTakenBack = false;
let mockRealTakeBack = false;
let mockInvoice: Record<string, unknown> = {};
let mockStatus = "SENT";
let mockReadOnly = false;
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: mockReadOnly, line: null, hintId: "ro-line" }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-31",
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useWriteOffInvoice: () => ({ mutate: mockWriteOff, isPending: false }),
    useReinstateInvoice: (onError: (err: Error) => void) =>
      mockRealTakeBack
        ? actual.useReinstateInvoice(onError)
        : { mutate: mockTakeBack, isPending: false, isSuccess: mockTakenBack },
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockStatus,
        total: "107.00",
        paidAmount: "0.00",
        balanceDue: mockStatus === "PAID" ? "0.00" : "107.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [],
        orderId: "o1",
        ...mockInvoice,
      },
      isLoading: false,
      isError: false,
    }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const menu = () => userEvent.setup({ pointerEventsCheck: 0 });
const openMore = () => menu().click(screen.getByRole("button", { name: "More actions" }));
// A menu entry that opens a dialog runs a tick after the menu closes.
const chooseWriteOff = async () => {
  await openMore();
  await menu().click(await screen.findByRole("menuitem", { name: "Write off" }));
  await screen.findByRole("dialog");
};

describe("invoices/[id]: Write off lives in the More menu (SA-1050 PR-A)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStatus = "SENT";
    mockReadOnly = false;
    mockTakenBack = false;
    mockInvoice = {};
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("is not under Record payment, which is one plain button now; Apply advance is in More (W-1870 V6)", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("record-payment-trigger")).not.toHaveAttribute("aria-haspopup");
    await openMore();
    expect(await screen.findByRole("menuitem", { name: "Apply advance" })).toBeInTheDocument();
  });

  it("is the danger item of the More menu on an open invoice", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    const item = await screen.findByRole("menuitem", { name: "Write off" });
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    expect(item.className).toMatch(/text-danger/);
  });

  it("is not offered once the invoice is no longer open", async () => {
    mockStatus = "PAID";
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    await screen.findByRole("menuitem", { name: /void invoice/i });
    expect(screen.queryByRole("menuitem", { name: "Write off" })).not.toBeInTheDocument();
  });

  it("stays in the menu but disabled while the workspace is read-only", async () => {
    mockReadOnly = true;
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    expect(await screen.findByRole("menuitem", { name: "Write off" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("the confirm states the amount and that it can be taken back", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await chooseWriteOff();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("write-off-amount")).toHaveTextContent("$107.00");
    expect(dialog).toHaveTextContent(
      "If the customer pays later, you can take the write-off back.",
    );
  });

  it("quick reasons fill the required text and the write-off sends it", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await chooseWriteOff();
    const dialog = screen.getByRole("dialog");
    for (const label of ["Customer closed", "Bankrupt", "Disputed", "Can't reach them", "Other"]) {
      expect(within(dialog).getByRole("button", { name: label })).toBeInTheDocument();
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "Bankrupt" }));
    expect(within(dialog).getByRole("textbox", { name: /reason/i })).toHaveValue("Bankrupt");
    fireEvent.click(within(dialog).getByRole("button", { name: "Write off" }));
    expect(mockWriteOff).toHaveBeenCalledTimes(1);
    expect(mockWriteOff.mock.calls[0][0]).toEqual({ id: "inv-1", reason: "Bankrupt" });
  });

  it("Other empties the text and asks for the person's own words", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await chooseWriteOff();
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disputed" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Other" }));
    const box = within(dialog).getByRole("textbox", { name: /reason/i });
    expect(box).toHaveValue("");
    expect(box).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "Write off" }));
    expect(mockWriteOff).not.toHaveBeenCalled();
    expect(within(dialog).getByText(/provide a reason/i)).toBeInTheDocument();
  });

  it("an empty reason is still refused", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await chooseWriteOff();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Write off" }));
    expect(mockWriteOff).not.toHaveBeenCalled();
  });
});

describe("invoices/[id]: Take write-off back (W-3625)", () => {
  const LABEL = "Take write-off back";
  const payment = (amount: string, method: string) => ({
    id: `p-${method}`,
    amount,
    method,
    status: "PAID",
    paidAt: "2026-09-05T00:00:00.000Z",
  });
  beforeEach(() => {
    jest.clearAllMocks();
    mockStatus = "WRITTEN_OFF";
    mockReadOnly = false;
    mockTakenBack = false;
    mockRealTakeBack = false;
    mockInvoice = { dueDate: "2027-01-10T00:00:00.000Z" };
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));
  const open = async (queryClient?: QueryClient) => {
    const view = renderWithProviders(<InvoiceDetailPage />, { queryClient });
    await openMore();
    await menu().click(await screen.findByRole("menuitem", { name: LABEL }));
    return { view, dialog: await screen.findByRole("dialog") };
  };

  it("stands where Write off stands, only on a written-off invoice, and not while read-only", async () => {
    const { unmount } = renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    expect(await screen.findByRole("menuitem", { name: LABEL })).toBeEnabled();
    // the refusals name the step now, so their lines are long: on a phone they wrap inside the screen
    expect(screen.getByRole("menu").className).toContain("max-w-[calc(100vw-2rem)]");
    expect(screen.queryByRole("menuitem", { name: "Write off" })).not.toBeInTheDocument();
    unmount();
    mockReadOnly = true;
    const again = renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    expect(await screen.findByRole("menuitem", { name: LABEL })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    again.unmount();
    mockStatus = "SENT";
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    await screen.findByRole("menuitem", { name: "Write off" });
    expect(screen.queryByRole("menuitem", { name: LABEL })).not.toBeInTheDocument();
  });

  it.each([
    ["nothing paid", {}, "Issued · Due in 10 days. The customer owes $107.00 again."],
    [
      "part paid",
      { payments: [payment("40.00", "CHECK")], paidAmount: "40.00" },
      "Partial · Due in 10 days. The customer owes $67.00 again.",
    ],
    [
      "overdue",
      { dueDate: "2026-12-21T00:00:00.000Z" },
      "Issued · Overdue by 10 days. The customer owes $107.00 again.",
    ],
    [
      "nothing owed",
      { payments: [payment("107.00", "CHECK")], paidAmount: "107.00" },
      "Paid. Nothing is owed on it.",
    ],
    [
      "paid with credit whose own check was returned",
      {
        payments: [payment("40.00", "ADVANCE")],
        paidAmount: "0.00",
        advanceApplied: "40.00",
        goneCredit: 40,
      },
      "The customer owes $107.00 again.",
    ],
  ])("says what happens to the invoice: %s", async (_case, invoice, sentence) => {
    mockInvoice = { ...mockInvoice, ...invoice };
    const { dialog } = await open();
    expect(within(dialog).getByTestId("take-back-result")).toHaveTextContent(sentence);
  });

  it.each([
    ["no date", { bookedLoss: 0 }, ["This write-off has no date"]],
    [
      "no date, grown by a returned check",
      { bookedLoss: 50 },
      [
        "$50.00 of this write-off was counted as a loss here, before tax. Taking it back adds that to your profit today. Any part without a date wasn't counted here.",
      ],
    ],
    ["a date", { writtenOffAt: "2026-11-30T00:00:00.000Z", bookedLoss: 100 }, []],
  ])("a write-off with %s: what the dialog says about profit", async (_c, facts, starts) => {
    mockInvoice = { ...mockInvoice, ...facts };
    const { dialog } = await open();
    const said = within(dialog)
      .queryAllByText(/profit/)
      .map((p) => p.textContent!);
    expect(said).toHaveLength(starts.length);
    starts.forEach((s, n) => expect(said[n]!.startsWith(s)).toBe(true));
  });

  // Someone took it back in another window, and went on from there: the dialog says what the invoice is now.
  const paid = (amount: string) => ({ payments: [payment(amount, "CHECK")], paidAmount: amount });
  const elsewhere: [string, string, Record<string, unknown>, string, boolean][] = [
    ["void", "VOID", { balanceDue: "0.00" }, "now Void. Nothing is owed on it.", false],
    ["paid", "PAID", paid("107.00"), "now Paid. Nothing is owed on it.", false],
    [
      "part paid",
      "PARTIAL",
      { ...paid("40.00"), balanceDue: "67.00" },
      "now Partial · Due in 10 days. The customer owes $67.00.",
      true,
    ],
    ["still sent", "SENT", {}, "now Issued · Due in 10 days. The customer owes $107.00.", true],
  ];
  it.each(
    elsewhere.flatMap(([name, ...rest]) => [
      [`${name}, before the press`, false, ...rest] as const,
      [`${name}, after the press`, true, ...rest] as const,
    ]),
  )(
    "taken back in another window, now %s",
    async (_c, pressed, status, facts, sentence, payable) => {
      const { view } = await open();
      mockTakenBack = pressed;
      mockStatus = status;
      mockInvoice = { ...mockInvoice, ...facts };
      view.rerender(<InvoiceDetailPage />);
      const dialog = screen.getByRole("dialog");
      expect(within(dialog).getByTestId("take-back-result")).toHaveTextContent(sentence);
      expect(dialog).not.toHaveTextContent(/profit|no date/);
      expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: LABEL })).not.toBeInTheDocument();
      expect(!!within(dialog).queryByRole("button", { name: "Record payment" })).toBe(payable);
    },
  );

  it("claims no debt between the answer and the invoice read again", async () => {
    const { view } = await open();
    mockTakenBack = true;
    view.rerender(<InvoiceDetailPage />);
    expect(screen.getByTestId("take-back-result")).not.toHaveTextContent(/owes|owed/);
  });

  const answer = (status: number, code?: string) => ({ response: { status, data: { code } } });
  it.each([
    ["refused", answer(409), "Couldn't take the write-off back", false],
    ["refused after the window was closed", answer(409), "Couldn't take the write-off back", true],
    ["lost", new Error("Network Error"), "Take-back not confirmed", false],
    ["cut off by the gateway", answer(504), "Take-back not confirmed", false],
    ["refused by a read-only workspace", answer(403, "READ_ONLY"), null, false],
  ])("a take-back %s: one message", async (_case, err, title, closed) => {
    mockRealTakeBack = true;
    let refuse: (e: unknown) => void = () => {};
    (apiClient.post as jest.Mock).mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    const appWide = jest.fn();
    const onError = (
      e: Error,
      _v: unknown,
      _c: unknown,
      m: Parameters<typeof handleMutationError>[1],
    ) => handleMutationError(e, m, appWide, { push: jest.fn() });
    const { dialog } = await open(
      new QueryClient({ mutationCache: new MutationCache({ onError }) }),
    );
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "paid" } });
    fireEvent.click(within(dialog).getByRole("button", { name: LABEL }));
    if (closed) fireEvent.keyDown(dialog, { key: "Escape" });
    await act(async () => refuse(err));
    const own = screen.queryAllByText(
      /^(Couldn't take the write-off back|Take-back not confirmed)$/,
    );
    expect(own.map((t) => t.textContent)).toEqual(title ? [title] : []);
    expect(appWide).toHaveBeenCalledTimes(title ? 0 : 1);
    if (closed) expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    else expect(within(dialog).getByRole("button", { name: LABEL })).toBeEnabled();
  });

  it("asks for a reason, sends it once, then offers Record payment", async () => {
    const { view, dialog } = await open();
    const save = within(dialog).getByRole("button", { name: LABEL });
    expect(save).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: " paid after all " },
    });
    fireEvent.click(save);
    expect(mockTakeBack).toHaveBeenCalledTimes(1);
    expect(mockTakeBack.mock.calls[0][0]).toEqual({ id: "inv-1", reason: "paid after all" });

    mockTakenBack = true;
    mockStatus = "SENT";
    view.rerender(<InvoiceDetailPage />);
    const done = screen.getByRole("dialog");
    expect(done).toHaveTextContent("Write-off taken back");
    fireEvent.click(within(done).getByRole("button", { name: "Record payment" }));
    const pay = await screen.findByRole("dialog", { name: /record payment/i });
    expect(within(pay).getByDisplayValue("107.00")).toBeInTheDocument();
  });
});
