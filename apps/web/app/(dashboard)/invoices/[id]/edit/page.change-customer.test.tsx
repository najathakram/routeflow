import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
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
// The invoice the page reads; a move bumps its token and customer, as the refetch after a move does.
let mockInvoice: Record<string, unknown> = {
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme One" },
  status: "DRAFT",
  updatedAt: "T1",
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [
    { id: "li-1", productId: "p1", description: "Widget", qty: 2, unitPrice: 5, subtotal: 10 },
  ],
};
const undoMutate = jest.fn(async () => {
  mockInvoice = { ...mockInvoice, updatedAt: "T3", customerId: "c1" };
  return { updatedAt: "T3" };
});
const moveMutate = jest.fn((_dto: unknown, h: { onSuccess: (r: unknown) => void }) => {
  mockInvoice = { ...mockInvoice, updatedAt: "T2", customerId: "c2" };
  h.onSuccess({ updatedAt: "T2" });
});
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useChangeInvoiceCustomer: () => ({
    mutate: moveMutate,
    mutateAsync: undoMutate,
    isPending: false,
  }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "c2", businessName: "Acme Two" }] } }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroups: () => [],
  usePriceEditAllowed: () => true,
}));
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
  it("Move, then Undo, then Save carries the post-Undo token", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.type(screen.getByLabelText("Search customers"), "Acme");
    await userEvent.click(
      await screen.findByRole("button", { name: "Acme Two" }, { timeout: 2000 }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Move to Acme Two" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(undoMutate).toHaveBeenCalled());
    await userEvent.click(await screen.findByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ expectedUpdatedAt: "T3" });
  });

  it("after a move the next Save carries the NEW token, not the one the form was opened with", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.type(screen.getByLabelText("Search customers"), "Acme");
    await userEvent.click(
      await screen.findByRole("button", { name: "Acme Two" }, { timeout: 2000 }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Move to Acme Two" }));
    await waitFor(() => expect(screen.getByText("Acme One")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ expectedUpdatedAt: "T2" });
  });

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
