import * as React from "react";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
let mockLed = false;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Gum", pricePerUnit: "5" }
          : url === "/settings"
            ? { taxRate: 0, invoiceLed: mockLed }
            : {},
      }),
    ),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
const mockRevert = jest.fn();
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
  useRevertInvoiceToDraft: () => ({ mutateAsync: mockRevert }),
}));
const mockSaleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSaleMutate, isPending: false }),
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

async function openOtherCharge() {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  return user;
}

async function recordSale(reply: Record<string, unknown>) {
  mockSaleMutate.mockImplementation((_body: unknown, opts: { onSuccess: (inv: unknown) => void }) =>
    opts.onSuccess({ id: "inv-9", ...reply }),
  );
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  await act(async () => {
    capturedOnScan!("012345678905");
  });
  await screen.findByDisplayValue("Gum");
  await user.click(screen.getAllByRole("button", { name: /issue invoice/i })[0]);
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  return mockToast.mock.calls[0][0] as {
    title: string;
    action?: { label: string; onClick: () => void };
  };
}

describe("W-1870 r2 F13: the sale's success toast offers Undo", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRevert.mockResolvedValue({});
    mockLed = false;
    mockDenied = [];
  });

  it("W-2915: switched off: no Undo, which the server would refuse", async () => {
    mockDenied = ["ISSUED_EDIT"];
    const toast = await recordSale({ status: "SENT" });
    expect(toast.action).toBeUndefined();
  });

  it("W-2616: an invoice-led sale offers no Undo (a sale is edited as it stands)", async () => {
    mockLed = true;
    const toast = await recordSale({ status: "SENT" });
    expect(toast.action).toBeUndefined();
  });

  it("the toast action is Undo, and clicking it posts the revert to draft for that invoice", async () => {
    const toast = await recordSale({ status: "SENT" });
    expect(toast.action?.label).toBe("Undo");
    toast.action!.onClick();
    expect(mockRevert).toHaveBeenCalledWith("inv-9");
    await waitFor(() =>
      expect(mockToast).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: expect.stringMatching(/moved back to draft/i),
          variant: "success",
        }),
      ),
    );
  });

  it("a refused revert says what may be wrong and offers Open invoice, which opens that invoice", async () => {
    mockRevert.mockRejectedValue({ response: { status: 409 } });
    const toast = await recordSale({ status: "SENT" });
    toast.action!.onClick();
    await waitFor(() => expect(mockToast.mock.calls.at(-1)![0].variant).toBe("error"));
    const err = mockToast.mock.calls.at(-1)![0] as {
      description: string;
      action?: { label: string; onClick: () => void };
    };
    expect(err.description).toBe(
      "It may have a payment, or it changed after you saved it. Check the invoice.",
    );
    expect(err.action?.label).toBe("Open invoice");
    err.action!.onClick();
    expect(mockPush).toHaveBeenCalledWith("/invoices/inv-9");
  });

  it("a 400 refusal shows the fallback with the action, and exactly one toast shows", async () => {
    mockRevert.mockRejectedValue({ response: { status: 400 } });
    const toast = await recordSale({ status: "SENT" });
    mockToast.mockClear();
    toast.action!.onClick();
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    const err = mockToast.mock.calls[0][0] as { description: string; action?: { label: string } };
    expect(err.description).toBe(
      "It may have a payment, or it changed after you saved it. Check the invoice.",
    );
    expect(err.action?.label).toBe("Open invoice");
  });

  it("an error with no response gets the house network copy, not a claimed cause", async () => {
    mockRevert.mockRejectedValue(new Error("Network Error"));
    const toast = await recordSale({ status: "SENT" });
    toast.action!.onClick();
    await waitFor(() => expect(mockToast.mock.calls.at(-1)![0].variant).toBe("error"));
    expect(mockToast.mock.calls.at(-1)![0].description).toBe(
      genericToastCopy(new Error("Network Error"), "x"),
    );
    expect(mockToast.mock.calls.at(-1)![0].description).not.toMatch(/payment/);
  });

  it("a deleted invoice (404) gets no Open invoice action", async () => {
    mockRevert.mockRejectedValue({ response: { status: 404 } });
    const toast = await recordSale({ status: "SENT" });
    toast.action!.onClick();
    await waitFor(() => expect(mockToast.mock.calls.at(-1)![0].variant).toBe("error"));
    expect(mockToast.mock.calls.at(-1)![0].action).toBeUndefined();
  });

  it("no Undo when the sale recorded a payment", async () => {
    const toast = await recordSale({ status: "SENT", amountPaid: 5 });
    expect(toast.action).toBeUndefined();
  });
});

describe("W-1870 r2 F13: Undo is offered only where the server accepts the revert", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(["DRAFT", "PARTIAL", "PAID", "VOID", undefined])(
    "a %s reply gives no Undo (deliver-later and saved drafts come back DRAFT)",
    async (status) => {
      const toast = await recordSale(status ? { status } : {});
      expect(toast.action).toBeUndefined();
    },
  );

  it.each(["SENT", "VIEWED", "OVERDUE"])("a %s reply gives Undo", async (status) => {
    const toast = await recordSale({ status });
    expect(toast.action?.label).toBe("Undo");
  });
});
