import * as React from "react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/**
 * W-1850 F5 (T6, T7): the composer saved and sent its preview draft to the FIRST customer picked. Pick A, Preview,
 * pick B, Save must bill B: the draft is moved to B first (its new token goes to the save), and when the move is
 * refused a fresh draft is created for B and the A draft stays as it was.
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
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-a", businessName: "Acme Alpha" },
        { id: "cust-b", businessName: "Acme Beta" },
      ],
    },
  }),
  useCustomerPrices: () => ({ data: [] }),
}));

let mockMoveRefused = false;
let mockMoveOff = false;
let mockMoveHeld: Promise<void> | undefined;
let mockMoveWarning = false;
const warning409 = {
  response: {
    status: 409,
    data: {
      code: "RESTRICTION_WARNING",
      message: "Some items are restricted.",
      warningHash: "rw1:abc",
      lines: [
        {
          lineKey: "n:0",
          productId: "prod-1",
          displayName: "Widget",
          outcome: "BLOCK",
          rules: [
            { id: "r1", states: ["CA"], legal: true, reasonText: "Restricted in CA: State ban." },
          ],
        },
      ],
    },
  },
};
const mockPost = jest.fn((url: string, _body?: unknown) => {
  if (url.endsWith("/change-customer")) {
    if (mockMoveWarning && !(_body as { warningHash?: string })?.warningHash) {
      return Promise.reject(warning409);
    }
    if (mockMoveOff) {
      return Promise.reject({
        response: { status: 409, data: { code: "CHANGE_CUSTOMER_OFF", message: "off" } },
      });
    }
    return mockMoveRefused
      ? Promise.reject({
          response: {
            status: 409,
            data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "NOT_DRAFT" },
          },
        })
      : Promise.resolve(mockMoveHeld).then(() => ({ data: { updatedAt: "T-MOVED" } }));
  }
  return Promise.resolve({ data: {} });
});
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
    post: (url: string, body?: unknown) => mockPost(url, body),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const mockCreate = jest.fn();
const updateInvoiceMutate = jest.fn((_vars: unknown, opts: { onSuccess?: () => unknown }) =>
  opts.onSuccess?.(),
);
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: jest.fn(),
    mutateAsync: (dto: unknown) => mockCreate(dto),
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

async function pick(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(name));
}

async function previewForAThenSaveForB(before?: (user: UserEvent) => Promise<void>) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  await pick(user, "Acme Alpha");
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  await user.click(screen.getByRole("button", { name: /^preview$/i }));
  await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/invoices/draft-a/pdf"));
  await user.click(screen.getByTitle("Remove customer"));
  await pick(user, "Acme Beta");
  await before?.(user);
  await user.click(screen.getByRole("button", { name: /save as draft|save draft/i }));
}

describe("W-1850 F5: the composer bills the customer picked last", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    capturedOnScan = undefined;
    mockMoveRefused = false;
    mockMoveOff = false;
    mockMoveHeld = undefined;
    mockMoveWarning = false;
    mockCreate.mockReset();
    mockCreate
      .mockResolvedValueOnce({ id: "draft-a", updatedAt: "T-A" })
      .mockResolvedValue({ id: "draft-b", updatedAt: "T-B" });
  });

  it("T6: pick A, Preview, pick B, Save moves the draft to B first and saves with the move's token", async () => {
    await previewForAThenSaveForB();
    await waitFor(() => expect(updateInvoiceMutate).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledWith(
      "/invoices/draft-a/change-customer",
      expect.objectContaining({ customerId: "cust-b" }),
    );
    const saved = updateInvoiceMutate.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).toMatchObject({
      id: "draft-a",
      customerId: "cust-b",
      expectedUpdatedAt: "T-MOVED",
    });
    const toasts = JSON.stringify(mockToast.mock.calls);
    expect(toasts).toContain("Acme Beta");
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("W-3425: Undo for a removed line waits while the draft moves", async () => {
    let release!: () => void;
    mockMoveHeld = new Promise<void>((done) => (release = done));
    await previewForAThenSaveForB(async (user) => {
      await user.click(screen.getByRole("button", { name: /add line item/i }));
      await user.click(screen.getAllByTitle("Remove item")[1]);
      expect(screen.getByText("Removed item")).toBeInTheDocument();
    });
    expect(updateInvoiceMutate).not.toHaveBeenCalled();
    expect(screen.queryByText("Removed item")).toBeNull();
    release();
    mockMoveHeld = undefined;
    await waitFor(() => expect(updateInvoiceMutate).toHaveBeenCalled());
  });

  it("T7: a refused move falls back to a fresh draft for B; the A draft id is dropped", async () => {
    mockMoveRefused = true;
    await previewForAThenSaveForB();
    await waitFor(() => expect(updateInvoiceMutate).toHaveBeenCalled());
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate.mock.calls[1][0]).toMatchObject({ customerId: "cust-b" });
    const saved = updateInvoiceMutate.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).toMatchObject({ id: "draft-b", customerId: "cust-b" });
  });

  it("W-1954: with the change-customer switch off the move is refused and the new invoice saves on a fresh draft", async () => {
    mockMoveOff = true;
    await previewForAThenSaveForB();
    await waitFor(() => expect(updateInvoiceMutate).toHaveBeenCalled());
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate.mock.calls[1][0]).toMatchObject({ customerId: "cust-b" });
    expect(updateInvoiceMutate.mock.calls[0][0]).toMatchObject({
      id: "draft-b",
      customerId: "cust-b",
    });
    expect(JSON.stringify(mockToast.mock.calls)).not.toMatch(/connection/i);
  });

  it("T8: a restriction warning on the move shows its copy (not a connection error); Sell anyway resends the move with the ack", async () => {
    mockMoveWarning = true;
    await previewForAThenSaveForB();
    expect(await screen.findByText("Restricted in CA: State ban.")).toBeInTheDocument();
    expect(JSON.stringify(mockToast.mock.calls)).not.toMatch(/connection/i);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Why is this sale OK?"), "Owner approved");
    await user.click(screen.getByRole("button", { name: "Sell anyway" }));
    await waitFor(() => expect(updateInvoiceMutate).toHaveBeenCalled());
    const moves = mockPost.mock.calls.filter((c) => String(c[0]).endsWith("/change-customer"));
    expect(moves).toHaveLength(2);
    expect(moves[1][1]).toMatchObject({
      customerId: "cust-b",
      warningHash: "rw1:abc",
      restrictionOverrides: [{ lineKey: "n:0", reason: "Owner approved" }],
    });
    expect(updateInvoiceMutate.mock.calls[0][0]).toMatchObject({
      id: "draft-a",
      expectedUpdatedAt: "T-MOVED",
    });
  });

  it("control: no customer change keeps the one draft and never calls the move", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(
      await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
    );
    await pick(user, "Acme Alpha");
    capturedOnScan!("012345678905");
    await screen.findByDisplayValue("Widget");
    await user.click(screen.getByRole("button", { name: /^preview$/i }));
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/invoices/draft-a/pdf"));
    await user.click(screen.getByRole("button", { name: /save as draft|save draft/i }));
    await waitFor(() => expect(updateInvoiceMutate).toHaveBeenCalled());
    expect(mockPost).not.toHaveBeenCalledWith(
      "/invoices/draft-a/change-customer",
      expect.anything(),
    );
  });
});
