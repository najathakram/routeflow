import * as React from "react";
import { act, fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { LoweredAfterPaymentLine } from "./LoweredAfterPaymentLine";

/** W-2590: the admin's one line for invoices lowered after payment, and what it opens to. */
let role = "TENANT_ADMIN";
let modes: Record<string, string> = {};
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role, tenantSlug: "acme" } }),
}));
jest.mock("@/lib/tenant-features", () => ({ useTenantFeatures: () => ({ data: { modes } }) }));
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
      totalBefore: 100,
      totalAfter: 80,
      lowered: 20,
      paidBack: 15,
      by: ["sam"],
    },
  ],
};
const LINE = /Invoices lowered after payment: 1, \$20\.00 in total/;

beforeEach(() => {
  role = "TENANT_ADMIN";
  modes = { invoice_led: "on" };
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
    expect(screen.getByText(/\$15\.00 paid back to the customer/)).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith("/invoices/lowered-after-payment");
  });

  it("is absent at 0", async () => {
    mockGet.mockResolvedValue({ data: { count: 0, total: 0, invoices: [] } });
    const { container } = renderWithProviders(<LoweredAfterPaymentLine />);
    await settle();
    expect(mockGet).toHaveBeenCalled();
    expect(container).not.toHaveTextContent("lowered");
  });

  it.each([
    ["a business that is not invoice-led", "TENANT_ADMIN", {}],
    ["a clerk", "OPERATOR", { invoice_led: "on" }],
    ["a driver", "DRIVER", { invoice_led: "on" }],
  ])("asks nothing and shows nothing for %s", async (_who, r, m) => {
    role = r as string;
    modes = m as Record<string, string>;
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
