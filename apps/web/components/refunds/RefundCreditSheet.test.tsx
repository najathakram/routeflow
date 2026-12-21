import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { createTestQueryClient, renderWithProviders } from "@/test-utils/render";
import { markReadOnlyToasted } from "@/lib/read-only-refusal";
import { RefundCreditSheet } from "./RefundCreditSheet";
import { useMayRefundMoney } from "@/lib/api/refunds";

const mockPost = jest.fn();
let mockRole: string | undefined = "OPERATOR";
let mockDenied: string[] = [];
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => mockPost(...a), get: jest.fn() },
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));

const source = {
  sourceKind: "ADVANCE" as const,
  sourceId: "adv-1",
  customerId: "c1",
  customerName: "Acme Foods",
  available: 40,
};
const onClose = jest.fn();
const show = () =>
  renderWithProviders(<RefundCreditSheet open onClose={onClose} source={source} />);
const amount = () => screen.getByLabelText("Amount ($)") as HTMLInputElement;
const payButton = () => screen.getByRole("button", { name: /^Refund/ });
const pick = (t = "CASH") =>
  fireEvent.change(screen.getByLabelText("Pay by"), { target: { value: t } });
const pay = () => {
  pick();
  fireEvent.click(payButton());
};
const serverError = (status: number, code: string) =>
  Object.assign(new Error("x"), {
    response: { status, data: { code, message: "RAW SERVER TEXT" } },
  });

describe("RefundCreditSheet (SA-1552 PR3b)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRole = "OPERATOR";
    mockDenied = [];
    mockPost.mockResolvedValue({ data: {} });
  });

  it("starts at the available amount, names the customer and says it is final", () => {
    show();
    expect(amount().value).toBe("40.00");
    expect(payButton().textContent).toBe("Refund $40.00");
    expect(screen.getByRole("dialog", { name: "Refund to Acme Foods" })).toBeTruthy();
    expect(
      screen.getByText(/This is final\. To take it back, create a new invoice\./),
    ).toBeTruthy();
    expect(screen.queryByText(/approval/i)).toBeNull();
  });

  it("Pay by has no default: Refund stays off until one is picked, then goes out with it", async () => {
    show();
    const select = screen.getByLabelText("Pay by") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect((payButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(payButton());
    expect(mockPost).not.toHaveBeenCalled();
    pick("ZELLE");
    fireEvent.change(screen.getByLabelText("Transfer reference (required)"), {
      target: { value: "Z-9" },
    });
    expect((payButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(payButton());
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0][1]).toMatchObject({ tender: "ZELLE", reference: "Z-9" });
  });

  it("never allows more than is available, and the message is tied to the field", () => {
    show();
    fireEvent.change(amount(), { target: { value: "40.01" } });
    expect((payButton() as HTMLButtonElement).disabled).toBe(true);
    expect(amount().getAttribute("aria-invalid")).toBe("true");
    const id = amount().getAttribute("aria-describedby") as string;
    expect(document.getElementById(id)?.textContent).toContain("up to $40.00");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(amount(), { target: { value: "12.505" } });
    expect((payButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(amount(), { target: { value: "12.50" } });
    pick();
    expect((payButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("asks for a reference unless it is cash, named by tender, and says what is missing", () => {
    show();
    expect(screen.queryByLabelText(/reference/i)).toBeNull();
    pick("CASH");
    expect(
      screen.getByText("Refunded from office cash. This does not change a till drawer."),
    ).toBeTruthy();
    expect(screen.queryByLabelText(/reference/i)).toBeNull();
    pick("CHECK");
    expect((payButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Enter the check number/)).toBeTruthy();
    expect(
      screen.getByText(/RouteFlow records this refund\. Write and send the check yourself\./),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Check number (required)"), {
      target: { value: "1042" },
    });
    expect((payButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Pay by"), { target: { value: "ACH" } });
    expect(screen.getByLabelText("Transfer reference (required)")).toBeTruthy();
  });

  it.each([
    ["CASH", "Refunded from office cash. This does not change a till drawer."],
    ["CHECK", "RouteFlow records this refund. Write and send the check yourself."],
    ["ACH", "RouteFlow records this refund. Send the transfer yourself."],
    ["ZELLE", "RouteFlow records this refund. Send the transfer yourself."],
    ["CREDIT_CARD", "RouteFlow records this refund. Refund the card on your card terminal."],
    ["OTHER", "RouteFlow records this refund. Pay the customer yourself."],
  ])("under Pay by, %s says what RouteFlow does and what you do", (tender, line) => {
    show();
    fireEvent.change(screen.getByLabelText("Pay by"), { target: { value: tender } });
    expect(screen.getByText(line)).toBeTruthy();
  });

  it("pays once with one key, closes and says so", async () => {
    show();
    pay();
    pay(); // double click
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [url, body, cfg] = mockPost.mock.calls[0];
    expect(url).toBe("/refunds");
    expect(body).toEqual({
      sourceKind: "ADVANCE",
      sourceId: "adv-1",
      customerId: "c1",
      amount: 40,
      tender: "CASH",
    });
    expect(cfg.headers["Idempotency-Key"]).toMatch(/\S{8,}/);
    expect(await screen.findByText("Refunded $40.00 to Acme Foods.")).toBeTruthy();
  });

  it("a reload that lowers the balance under the open sheet keeps the key and the amount", async () => {
    mockPost.mockRejectedValueOnce(new Error("Network Error")).mockResolvedValue({ data: {} });
    const r = show();
    pay();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    r.rerender(<RefundCreditSheet open onClose={onClose} source={{ ...source, available: 0 }} />);
    expect(amount().value).toBe("40.00");
    fireEvent.click(await screen.findByRole("button", { name: "Refund $40.00" })); // a retry after the lost answer
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    const [first, second] = mockPost.mock.calls;
    expect(second[2].headers["Idempotency-Key"]).toBe(first[2].headers["Idempotency-Key"]);
    expect(second[1].amount).toBe(40);
  });

  it("a second open gets a new key", async () => {
    const r = show();
    pay();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    r.rerender(<RefundCreditSheet open={false} onClose={onClose} source={source} />);
    r.rerender(<RefundCreditSheet open onClose={onClose} source={source} />);
    pay();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    const [one, two] = mockPost.mock.calls;
    expect(two[2].headers["Idempotency-Key"]).not.toBe(one[2].headers["Idempotency-Key"]);
  });

  it("reloads the customer and credit memo lists after success and after a 409", async () => {
    const queryClient = createTestQueryClient();
    const spy = jest.spyOn(queryClient, "invalidateQueries");
    const r = renderWithProviders(<RefundCreditSheet open onClose={onClose} source={source} />, {
      queryClient,
    });
    pay();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(spy.mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey)).toEqual([
      ["customers", "c1"],
      ["credit-notes"],
    ]);
    spy.mockClear();
    r.rerender(<RefundCreditSheet open={false} onClose={onClose} source={source} />);
    r.rerender(<RefundCreditSheet open onClose={onClose} source={source} />);
    mockPost.mockRejectedValue(serverError(409, "REFUND_CREDIT_CHANGED"));
    pay();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
  });

  it.each([
    [
      "REFUND_CREDIT_CHANGED",
      409,
      /This credit changed while you were looking.*Nothing was refunded/,
    ],
    [
      "REFUND_NOT_AVAILABLE",
      409,
      /frozen, waiting for its payment to clear, void or expired\. Nothing was refunded\. Check the credit's status on this page/,
    ],
    [
      "IDEMPOTENCY_KEY_CONFLICT",
      409,
      /This refund was already recorded\. Nothing more was refunded\./,
    ],
    [
      "REFUND_NEEDS_PAID_INVOICE",
      409,
      /can't be refunded until its invoice is paid in full\. Nothing was refunded\. Apply it/,
    ],
    [
      "REFUND_PAID_WITH_STORE_CREDIT",
      409,
      /invoice was paid with credit, so it can't be refunded in money\. Nothing was refunded\. Apply it to an invoice instead/,
    ],
    [
      "WALK_IN_STORE_CREDIT_REFUSED",
      409,
      /A walk-in sale's credit can't be refunded in money\. Nothing was refunded\./,
    ],
    ["REFUND_REQUEST_INVALID", 400, /Check the amount and the refund details/],
    ["REFUND_NOT_PERMITTED", 403, /Ask an admin\./],
    ["COUNTER_SALE_DAY_CLOSED", 409, /This day is closed, so this can't be refunded/],
  ])("%s says a plain sentence, never the server text", async (code, status, copy) => {
    mockPost.mockRejectedValue(serverError(status, code));
    show();
    pay();
    expect(await screen.findByText(copy)).toBeTruthy();
    expect(screen.queryByText("RAW SERVER TEXT")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(status === 409 ? 1 : 0);
  });

  it("a read-only refusal gives one toast: the shared one, not a second from the sheet", async () => {
    mockPost.mockRejectedValue(serverError(403, "READ_ONLY"));
    show();
    pay();
    await waitFor(() =>
      expect(
        screen.getAllByRole("status").length + screen.queryAllByRole("alert").length,
      ).toBeGreaterThan(0),
    );
    expect(screen.queryByText("Couldn't refund")).toBeNull();
  });

  it("a read-only refusal the global toast already showed gives the sheet no toast", async () => {
    const err = serverError(403, "READ_ONLY");
    markReadOnlyToasted(err);
    mockPost.mockRejectedValue(err);
    show();
    pay();
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Couldn't refund")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("useMayRefundMoney", () => {
  const Probe = () => <p>{useMayRefundMoney() ? "may" : "may not"}</p>;
  it.each([
    ["OPERATOR", [], "may"],
    ["TENANT_ADMIN", ["FINANCE"], "may"],
    ["OPERATOR", ["FINANCE"], "may not"],
    ["DRIVER", [], "may not"],
    ["BUYER", [], "may not"],
    [undefined, [], "may not"],
  ])("%s with %j denied: %s", (role, denied, expected) => {
    mockRole = role;
    mockDenied = denied as string[];
    renderWithProviders(<Probe />);
    expect(screen.getByText(expected)).toBeTruthy();
  });
});

describe("RefundCreditSheet: why Refund is off (R-3329 B6)", () => {
  it("says what to do under Pay by, and the disabled Refund button points at it", () => {
    renderWithProviders(<RefundCreditSheet open onClose={jest.fn()} source={source} />);
    const note = screen.getByText("Choose how you'll pay the customer to continue.");
    const button = screen.getByRole("button", { name: /^Refund/ });
    expect(button.getAttribute("aria-describedby")).toBe(note.id);
    fireEvent.change(screen.getByLabelText("Pay by"), { target: { value: "CASH" } });
    expect(screen.queryByText("Choose how you'll pay the customer to continue.")).toBeNull();
    expect(
      screen.getByRole("button", { name: /^Refund/ }).getAttribute("aria-describedby"),
    ).toBeNull();
  });
});
