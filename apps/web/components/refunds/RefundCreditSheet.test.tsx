import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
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
const payButton = () => screen.getByRole("button", { name: /^Pay/ });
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
    expect(payButton().textContent).toBe("Pay $40.00 to Acme Foods");
    expect(
      screen.getByText(/This is final\. To take it back, create a new invoice\./),
    ).toBeTruthy();
    expect(screen.queryByText(/approval/i)).toBeNull();
  });

  it("never allows more than is available", () => {
    show();
    fireEvent.change(amount(), { target: { value: "40.01" } });
    expect((payButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("up to $40.00");
    fireEvent.change(amount(), { target: { value: "12.50" } });
    expect((payButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("asks for a reference unless it is cash", () => {
    show();
    expect(screen.queryByLabelText(/reference/i)).toBeNull();
    fireEvent.change(screen.getByLabelText("Pay by"), { target: { value: "CHECK" } });
    expect((payButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/reference/i), { target: { value: "1042" } });
    expect((payButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("pays once with one key, closes and says so", async () => {
    show();
    fireEvent.click(payButton());
    fireEvent.click(payButton()); // double click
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
    expect(await screen.findByText("Paid $40.00 to Acme Foods.")).toBeTruthy();
  });

  it("says a plain sentence when the credit changed, never the server text, and closes", async () => {
    mockPost.mockRejectedValue(serverError(409, "REFUND_CREDIT_CHANGED"));
    show();
    fireEvent.click(payButton());
    expect(await screen.findByText(/This credit changed while you were looking/)).toBeTruthy();
    expect(screen.queryByText("RAW SERVER TEXT")).toBeNull();
    expect(onClose).toHaveBeenCalled();
  });

  it("says its own sentence when the day is closed", async () => {
    mockPost.mockRejectedValue(serverError(409, "COUNTER_SALE_DAY_CLOSED"));
    show();
    fireEvent.click(payButton());
    expect(
      await screen.findByText(/This day is closed, so the money can't be paid out/),
    ).toBeTruthy();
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
