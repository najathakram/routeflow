import * as React from "react";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderWithProviders } from "@/test-utils/render";
import { RecordKitProvider } from "@/components/record-kit/record-leave-guard";
import EditInvoicePage from "./page";

/**
 * W-1850 T17: with unsaved edits the Customer card asks to save first (never a silent discard).
 * Base: W-1502 item 37, wrong value today: on invoice edit a typed value was lost to one click on a link, with
 * no question. With the record kit mounted, a dirty draft asks "Discard your changes?" and Keep editing keeps the
 * typed value.
 */

const updateMutate = jest.fn();
const appRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  refresh: jest.fn(),
  back: jest.fn(),
  forward: jest.fn(),
  prefetch: jest.fn(),
};

// The page's router is the one the kit guards (the App Router context under RecordKitProvider), as in the app.
jest.mock("next/navigation", () => {
  const { useContext } = jest.requireActual<typeof import("react")>("react");
  const { AppRouterContext: Ctx } = jest.requireActual<
    typeof import("next/dist/shared/lib/app-router-context.shared-runtime")
  >("next/dist/shared/lib/app-router-context.shared-runtime");
  return { useParams: () => ({ id: "inv-1" }), useRouter: () => useContext(Ctx) };
});
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({
    data: {
      id: "inv-1",
      invoiceNumber: "INV-0001",
      customerId: "c1",
      status: "DRAFT",
      issueDate: "2026-09-20T00:00:00.000Z",
      discount: 0,
      shippingFee: 0,
      items: [
        { id: "li-1", productId: "p1", description: "Widget", qty: 2, unitPrice: 5, subtotal: 10 },
      ],
    },
    isLoading: false,
    isError: false,
  }),
  useChangeInvoiceCustomer: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: undefined }) }));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

function renderPage() {
  return renderWithProviders(
    <AppRouterContext.Provider value={appRouter as never}>
      <RecordKitProvider>
        <EditInvoicePage />
      </RecordKitProvider>
    </AppRouterContext.Provider>,
  );
}

beforeEach(() => jest.clearAllMocks());

describe("invoice edit: Customer card (W-1850)", () => {
  it("clean: Change is enabled; after a typed edit the card says Save your changes first", async () => {
    renderPage();
    const change = screen.getByRole("button", { name: "Change" });
    expect(change).toBeEnabled();
    expect(screen.queryByText("Save your changes first.")).toBeNull();
    await userEvent.type(screen.getByPlaceholderText("e.g. PO-1234"), "PO-77");
    expect(screen.getByText("Save your changes first.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change" })).toBeDisabled();
  });
});
