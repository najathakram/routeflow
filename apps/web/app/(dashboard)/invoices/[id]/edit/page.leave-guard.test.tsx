import * as React from "react";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderWithProviders } from "@/test-utils/render";
import { RecordKitProvider } from "@/components/record-kit/record-leave-guard";
import EditInvoicePage from "./page";

/**
 * W-1502 track B (item 37), wrong value today: on invoice edit a typed value was lost to one click on a link, with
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
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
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

describe("invoice edit — leave guard (item 37)", () => {
  it("a typed PO number + the back link asks first; Keep editing keeps the value", async () => {
    renderPage();
    const po = screen.getByPlaceholderText("e.g. PO-1234");
    await userEvent.type(po, "PO-77");

    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      screen.getByRole("link", { name: /INV-0001/ }).dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(await screen.findByText("Discard your changes?")).toBeInTheDocument();
    expect(screen.getByText(/unsaved edits to this invoice/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByPlaceholderText("e.g. PO-1234")).toHaveValue("PO-77");
    expect(appRouter.push).not.toHaveBeenCalled();
  });

  it("Save on a dirty draft goes to the invoice with no question", async () => {
    updateMutate.mockImplementation((_dto: unknown, h: { onSuccess: () => void }) => h.onSuccess());
    renderPage();
    await userEvent.type(screen.getByPlaceholderText("e.g. PO-1234"), "PO-77");
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(appRouter.push).toHaveBeenCalledWith("/invoices/inv-1"));
    expect(screen.queryByText("Discard your changes?")).toBeNull();
  });

  it("Discard after the back link goes to the invoice through the router", async () => {
    renderPage();
    await userEvent.type(screen.getByPlaceholderText("e.g. PO-1234"), "PO-77");
    act(() => {
      screen
        .getByRole("link", { name: /INV-0001/ })
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(appRouter.push).toHaveBeenCalledWith("/invoices/inv-1"));
  });

  it("an opened, untouched draft does not block the browser's tab close", () => {
    renderPage();
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
  });
});
