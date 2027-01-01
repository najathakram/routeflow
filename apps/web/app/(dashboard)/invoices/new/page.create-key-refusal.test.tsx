import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { INVOICE_REPLAY_TARGET_REMOVED_COPY } from "@routeflow/types/sale-attempt";
import NewInvoicePage from "./page";

/**
 * IF-1a R-633d2: the composer's own create-error toasts (Save and issue, Save as draft, Preview, Download) name POST
 * /invoices' key outcomes. A 409 INVOICE_CREATE_KEY_CONFLICT means the key's first invoice WAS saved, so "try again"
 * would create a second one; a 410 INVOICE_REPLAY_TARGET_REMOVED means that invoice was voided or deleted.
 */

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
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

const mockPost = jest.fn(() => Promise.resolve({ data: {} }));
const mockGet = jest.fn((url: string) => {
  if (url.startsWith("/products/barcode/")) {
    return Promise.resolve({
      data: { id: "prod-1", name: "Widget", pricePerUnit: "9.99" },
    });
  }
  if (url.endsWith("/pdf")) return Promise.resolve({ data: {} });
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: () => mockPost(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

let mockCreateError: unknown;
const createMutate = jest.fn((_v: unknown, o: { onError?: (e: unknown) => unknown }) =>
  o.onError?.(mockCreateError),
);
let mockUpdateError: unknown;
const updateInvoiceMutate = jest.fn(
  (_vars: unknown, opts: { onSuccess?: () => unknown; onError?: (e: unknown) => unknown }) =>
    mockUpdateError ? opts.onError?.(mockUpdateError) : opts.onSuccess?.(),
);
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: (v: unknown, o: { onError?: (e: unknown) => unknown }) => createMutate(v, o),
    mutateAsync: () =>
      mockCreateError ? Promise.reject(mockCreateError) : Promise.resolve({ id: "inv-9" }),
    isPending: false,
  }),
  useUpdateInvoice: () => ({
    mutate: (v: unknown, o: { onSuccess?: () => unknown }) => updateInvoiceMutate(v, o),
    mutateAsync: jest.fn().mockResolvedValue({}),
    isPending: false,
  }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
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
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));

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

async function fillAndClick(button: RegExp) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  await user.click(await screen.findByRole("button", { name: button }));
}

const reused = {
  response: {
    status: 409,
    data: { code: "INVOICE_CREATE_KEY_CONFLICT", message: "raw", savedInvoiceId: "inv-1" },
  },
};
const removed = {
  response: { status: 410, data: { code: "INVOICE_REPLAY_TARGET_REMOVED", message: "raw" } },
};
const toasts = () => mockToast.mock.calls.map((c) => c[0]);
/** W-2762: what happened, the way to the earlier invoice, and what one more press does. */
const ALREADY_SAVED = {
  title: "Invoice already saved",
  description: "Your earlier invoice was saved. Open it, or press Save again to make a second one.",
  action: { label: "Open invoice", onClick: expect.any(Function) },
};
const PLAIN = /check your inputs and try again/i;

describe("IF-1a R-633d2: the composer names the create key's outcome", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    capturedOnScan = undefined;
    mockUpdateError = undefined;
  });

  it("W-3624: a save on a draft deleted meanwhile (404) says it is gone, not to check the inputs", async () => {
    mockCreateError = undefined;
    mockUpdateError = { response: { status: 404, data: { message: "Invoice not found" } } };
    await fillAndClick(/^download$/i);
    const save = screen.getByRole("button", { name: /save as draft/i });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.setup().click(save);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Failed to save invoice",
          description: "That item no longer exists. Refresh and try again.",
        }),
      ),
    );
  });

  it("Save and issue, 409 reused key: 'your earlier invoice was saved', never 'try again'", async () => {
    mockCreateError = reused;
    await fillAndClick(/save and issue/i);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining(ALREADY_SAVED)),
    );
    expect(JSON.stringify(toasts())).not.toMatch(PLAIN);
    act(() => toasts()[0].action.onClick());
    expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1");
  });

  it("Save as draft, 410 removed: 'that invoice was voided or deleted'", async () => {
    mockCreateError = removed;
    await fillAndClick(/save as draft/i);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Failed to create invoice",
          description: INVOICE_REPLAY_TARGET_REMOVED_COPY,
          variant: "error",
        }),
      ),
    );
    expect(JSON.stringify(toasts())).not.toMatch(PLAIN);
  });

  it("Preview, 409 reused key: the preview's toast says the earlier invoice was saved", async () => {
    mockCreateError = reused;
    await fillAndClick(/^preview$/i);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining(ALREADY_SAVED)),
    );
    expect(JSON.stringify(toasts())).not.toMatch(PLAIN);
  });

  it("Download, 410 removed: the download's toast says the invoice was voided or deleted", async () => {
    mockCreateError = removed;
    await fillAndClick(/^download$/i);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ description: INVOICE_REPLAY_TARGET_REMOVED_COPY }),
      ),
    );
  });

  it("control: any other create error keeps 'Failed to create invoice' with the plain line", async () => {
    mockCreateError = { response: { status: 400, data: { code: "VALIDATION_FAILED" } } };
    await fillAndClick(/save and issue/i);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Failed to create invoice",
          description: "Please check your inputs and try again.",
        }),
      ),
    );
  });
});
