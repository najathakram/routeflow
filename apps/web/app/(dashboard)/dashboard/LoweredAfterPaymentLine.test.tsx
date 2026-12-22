import * as React from "react";
import { act, fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { LoweredAfterPaymentLine } from "./LoweredAfterPaymentLine";

/** W-2590: the admin's one line for invoices lowered after payment, and what it opens to. */
let role = "TENANT_ADMIN";
let led = true;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role, tenantSlug: "acme" } }),
}));
jest.mock("@/lib/invoice-first-business", () => ({ useInvoiceLedSwitch: () => led }));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockGet(...a) },
}));

const one = {
  count: 1,
  total: 20,
  invoices: [
    {
      invoiceId: "a",
      invoiceNumber: "INV-1001",
      customerName: "Acme Retail",
      day: "2026-03-09",
      reason: "Damaged in transit",
      totalBefore: 100,
      totalAfter: 80,
      lowered: 20,
      fromPaid: false,
      paidBack: 15,
      by: [{ byName: "sam", byUserId: "u1", bySupport: false }],
    },
  ],
};
const LINE = /Invoices lowered after payment in the last 7 days: 1, \$20\.00 in total/;

beforeEach(() => {
  role = "TENANT_ADMIN";
  led = true;
  mockGet.mockReset().mockResolvedValue({ data: one });
});
const settle = () => act(async () => {});

describe("LoweredAfterPaymentLine", () => {
  it("shows the line, and opens to who, which invoice, how much and money paid back", async () => {
    renderWithProviders(<LoweredAfterPaymentLine />);
    const line = await screen.findByRole("button", { name: LINE });
    expect(line).toHaveAttribute("aria-expanded", "false");
    expect(line.className).toContain("min-h-[44px]");
    fireEvent.click(line);
    expect(screen.getByRole("link", { name: "INV-1001" })).toHaveAttribute("href", "/invoices/a");
    expect(screen.getByText(/\$100\.00 to \$80\.00, by sam/)).toBeInTheDocument();
    expect(screen.getByText("$15.00 paid back")).toBeInTheDocument();
    expect(screen.getByText(/Acme Retail · Mar 9/)).toBeInTheDocument();
    expect(screen.getByText("Reason: Damaged in transit")).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith("/invoices/lowered-after-payment");
  });

  it("a row raised back says so, with the money paid back", async () => {
    const row = { ...one.invoices[0], totalAfter: 100, lowered: 0, paidBack: 20, reason: null };
    mockGet.mockResolvedValue({ data: { count: 1, total: 0, invoices: [row] } });
    renderWithProviders(<LoweredAfterPaymentLine />);
    fireEvent.click(await screen.findByRole("button", { name: /in the last 7 days: 1/ }));
    expect(
      screen.getByText("Lowered, then raised back to $100.00. Lowered by sam"),
    ).toBeInTheDocument();
    expect(screen.getByText("$20.00 paid back")).toBeInTheDocument();
    expect(screen.queryByText(/lower:/)).toBeNull();
    expect(screen.queryByText(/Reason:/)).toBeNull();
  });

  it("names the editor in the revision history's words", async () => {
    const by = [
      { byName: null, byUserId: "gone", bySupport: false },
      { byName: null, byUserId: null, bySupport: false },
      { byName: "kim", byUserId: "u2", bySupport: true },
    ];
    mockGet.mockResolvedValue({ data: { ...one, invoices: [{ ...one.invoices[0], by }] } });
    renderWithProviders(<LoweredAfterPaymentLine />);
    fireEvent.click(await screen.findByRole("button", { name: LINE }));
    expect(
      screen.getByText(/by A removed user, System, kim · RouteFlow support/),
    ).toBeInTheDocument();
  });

  it("says 'below what was paid' when the invoice never had the from figure", async () => {
    const row = {
      ...one.invoices[0],
      totalBefore: 120,
      totalAfter: 110,
      lowered: 10,
      fromPaid: true,
    };
    mockGet.mockResolvedValue({ data: { count: 1, total: 10, invoices: [row] } });
    renderWithProviders(<LoweredAfterPaymentLine />);
    fireEvent.click(await screen.findByRole("button", { name: /in the last 7 days: 1/ }));
    expect(screen.getByText("$10.00 below what was paid, now $110.00, by sam")).toBeInTheDocument();
  });

  it("goes away when the switch goes off after it loaded", async () => {
    const { rerender } = renderWithProviders(<LoweredAfterPaymentLine />);
    expect(await screen.findByRole("button", { name: LINE })).toBeInTheDocument();
    led = false;
    rerender(<LoweredAfterPaymentLine />);
    expect(screen.queryByRole("button", { name: LINE })).toBeNull();
  });

  it("is absent at 0", async () => {
    mockGet.mockResolvedValue({ data: { count: 0, total: 0, invoices: [] } });
    const { container } = renderWithProviders(<LoweredAfterPaymentLine />);
    await settle();
    expect(mockGet).toHaveBeenCalled();
    expect(container).not.toHaveTextContent("lowered");
  });

  it.each([
    ["a business that is not invoice-led", "TENANT_ADMIN", false],
    ["a clerk", "OPERATOR", true],
    ["a driver", "DRIVER", true],
  ])("asks nothing and shows nothing for %s", async (_who, r, on) => {
    role = r as string;
    led = on as boolean;
    const { container } = renderWithProviders(<LoweredAfterPaymentLine />);
    await settle();
    expect(mockGet).not.toHaveBeenCalled();
    expect(container).not.toHaveTextContent("lowered");
  });

  it("says so, with Retry, when it cannot load", async () => {
    mockGet.mockRejectedValue(new Error("down"));
    renderWithProviders(<LoweredAfterPaymentLine />);
    expect(
      await screen.findByText(
        "Couldn't load invoices lowered after payment.",
        {},
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
