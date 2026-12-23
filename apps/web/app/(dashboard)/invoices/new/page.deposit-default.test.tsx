import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/**
 * C-3 (owner box 2 = A): picking a customer prefills the deposit from the customer's deposit, else the business
 * default (`effectiveDepositPercent`, the same fold the server applies when the field is left empty), due on the
 * issue date. Staff can change or clear it; a cleared deposit posts `depositPercent: null` so the server does not
 * put the default back.
 */

jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-03",
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));

let mockCustomer: Record<string, unknown> = {};
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [mockCustomer] } }),
  useCustomerPrices: () => ({ data: [] }),
}));

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Widget", pricePerUnit: "9.99" }
          : {},
      }),
    post: jest.fn(() => Promise.resolve({ data: {} })),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

let mockTenantDeposit: number | null = null;
const mockCreate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: (dto: unknown) => mockCreate(dto),
    mutateAsync: jest.fn().mockResolvedValue({ id: "draft-1" }),
    isPending: false,
  }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: { depositDefaultPercent: mockTenantDeposit } }),
}));

jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: jest.fn(), isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));

let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

async function pickCustomerWithALine() {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  return user;
}

const saveDraft = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: /^save as draft$/i }));
  await waitFor(() => expect(mockCreate).toHaveBeenCalled());
  return mockCreate.mock.calls[0][0] as Record<string, unknown>;
};

describe("C-3 web composer: default deposit prefill", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    capturedOnScan = undefined;
    mockTenantDeposit = null;
    mockCustomer = { id: "cust-1", businessName: "Acme Co", defaultDepositPercent: "50.00" };
  });

  it("picking a customer with a 50% deposit opens the section at 50, due on the issue date (wrong: closed)", async () => {
    const user = await pickCustomerWithALine();
    expect(screen.getByText("Deposit %")).toBeInTheDocument();
    const dto = await saveDraft(user);
    expect(dto.depositPercent).toBe(50);
    expect(dto.depositDueDate).toBe("2026-12-03"); // the issue date (the tenant's day)
  });

  it("no customer setting takes the business default", async () => {
    mockCustomer = { id: "cust-1", businessName: "Acme Co", defaultDepositPercent: null };
    mockTenantDeposit = 25;
    const user = await pickCustomerWithALine();
    expect((await saveDraft(user)).depositPercent).toBe(25);
  });

  it("clearing the prefilled deposit sends depositPercent: null", async () => {
    const user = await pickCustomerWithALine();
    await user.click(screen.getByRole("button", { name: /remove deposit/i }));
    const dto = await saveDraft(user);
    expect(dto).toHaveProperty("depositPercent", null);
    expect(dto.depositDueDate).toBeUndefined();
  });

  it("control: no deposit anywhere keeps the section closed and sends no deposit key", async () => {
    mockCustomer = { id: "cust-1", businessName: "Acme Co", defaultDepositPercent: null };
    const user = await pickCustomerWithALine();
    expect(screen.getByRole("button", { name: /add deposit/i })).toBeInTheDocument();
    expect(await saveDraft(user)).not.toHaveProperty("depositPercent");
  });
});

// W-2721: 0% means no deposit; it never becomes 0.01%.
describe("a deposit typed as 0%", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    capturedOnScan = undefined;
    mockTenantDeposit = null;
    mockCustomer = { id: "cust-1", businessName: "Acme Co", defaultDepositPercent: "50.00" };
  });

  it("stays 0 on leaving and saves with no deposit", async () => {
    const user = await pickCustomerWithALine();
    const percent = screen.getByDisplayValue("50.00");
    await user.clear(percent);
    await user.type(percent, "0");
    await user.tab();
    expect(percent).toHaveValue("0.00");
    const dto = await saveDraft(user);
    expect(dto).toHaveProperty("depositPercent", null);
    expect(dto.depositDueDate).toBeUndefined();
  });

  it("says the date isn't saved at 0%, until the percent goes above 0", async () => {
    const user = await pickCustomerWithALine();
    const note = "No deposit, so this date isn't saved.";
    const percent = screen.getByDisplayValue("50.00");
    expect(screen.queryByText(note)).toBeNull();
    await user.clear(percent);
    expect(screen.queryByText(note)).toBeNull(); // blank is not a typed 0
    await user.type(percent, "0");
    expect(screen.getByText(note)).toBeInTheDocument();
    const date = screen.getByText(note).parentElement!.querySelector("input");
    expect(date).toHaveAccessibleDescription(note);
    await user.clear(percent);
    await user.type(percent, "25");
    expect(screen.queryByText(note)).toBeNull();
  });
});
