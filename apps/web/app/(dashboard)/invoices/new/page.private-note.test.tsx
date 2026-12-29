import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, cleanup, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import NewInvoicePage from "./page";
import { heldInvoiceNote } from "@/lib/held-invoice-note";

/**
 * W-3530: a private note typed on New invoice is never part of the sale, so the sale cannot fail or wait because of it;
 * the opened invoice gets it (components/InvoiceNote.test.tsx has that half). Harness from page.sale-key.test.tsx.
 */

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

let mockCustomers: Array<Record<string, unknown>> = [];
const mockCreateSale = jest.fn();
const mockToast = jest.fn();
const mockDismiss = jest.fn();
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: () => ({ data: [] }),
}));

let mockBarcodeProduct: Record<string, unknown> | undefined;
const mockApiPost = jest.fn();
const mockApiPatch = jest.fn();
const mockApiGet = jest.fn((url: string) => {
  if (url.startsWith("/products/barcode/")) {
    return mockBarcodeProduct
      ? Promise.resolve({ data: mockBarcodeProduct })
      : Promise.reject(new Error("not found"));
  }
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const createInvoiceMutate = jest.fn();
const createInvoiceMutateAsync = jest.fn();
const updateInvoiceMutate = jest.fn();
const updateInvoiceMutateAsync = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: createInvoiceMutate,
    mutateAsync: createInvoiceMutateAsync,
    isPending: false,
  }),
  useUpdateInvoice: () => ({
    mutate: updateInvoiceMutate,
    mutateAsync: updateInvoiceMutateAsync,
    isPending: false,
  }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));

jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));

jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockApiGet(url),
    post: (...args: unknown[]) => mockApiPost(...args),
    patch: (...args: unknown[]) => mockApiPatch(...args),
    delete: jest.fn(),
  },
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

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast, dismiss: mockDismiss }),
}));

const WIDGET = { id: "prod-1", name: "Widget", pricePerUnit: "9.99" };

const submit = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: /issue invoice/i }));
};
const callOpts = (n: number) =>
  mockCreateSale.mock.calls[n][1] as {
    onSuccess: (r: unknown) => void;
    onError: (e: unknown) => void;
  };

async function openSaleWithLine(basis = /^new invoice/i) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  return user;
}

describe("the private note on New invoice (W-3530)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockCustomers = [{ id: "cust-1", businessName: "Acme Co" }];
    mockBarcodeProduct = WIDGET;
    mockApiPost.mockResolvedValue({ data: {} });
    mockApiPatch.mockRejectedValue(new Error("Network Error"));
  });

  const typeNote = (user: ReturnType<typeof userEvent.setup>) =>
    user.type(screen.getByRole("textbox", { name: "Private note" }), "ACME-SECRET-NOTE");

  it("the sale goes out without it, and the invoice opens with it although its own save failed", async () => {
    const user = await openSaleWithLine();
    await typeNote(user);
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(mockCreateSale.mock.calls[0][0])).not.toContain("ACME-SECRET-NOTE");
    expect(mockApiPatch).not.toHaveBeenCalled();

    act(() => callOpts(0).onSuccess({ id: "inv-1" }));
    expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1");
    await waitFor(() =>
      expect(mockApiPatch).toHaveBeenCalledWith("/invoices/inv-1/note", {
        note: "ACME-SECRET-NOTE",
        expected: null,
      }),
    );
    expect(heldInvoiceNote("inv-1")?.note).toBe("ACME-SECRET-NOTE");
  });

  it("no answer to the sale: the invoice it did make still gets the note", async () => {
    const user = await openSaleWithLine();
    await typeNote(user);
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    act(() =>
      callOpts(0).onError({
        response: { status: 400, data: { invoiceId: "inv-9", orderId: "o" } },
      }),
    );
    await user.click(await screen.findByRole("link", { name: /open/i }));
    expect(heldInvoiceNote("inv-9")?.note).toBe("ACME-SECRET-NOTE");
  });

  it.each([
    ["no order or invoice named", { response: { status: 503, data: {} } }, /recent orders/i],
    ["an order named", { response: { status: 400, data: { orderId: "o-9" } } }, /open order/i],
  ])("no answer to the sale, %s: the panel shows the note to copy", async (_n, err, link) => {
    const user = await openSaleWithLine();
    await typeNote(user);
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    act(() => callOpts(0).onError(err));
    const panel = await screen.findByTestId("sale-unknown");
    expect(within(panel).getByRole("link", { name: link })).toBeInTheDocument();
    expect(panel).toHaveTextContent(/private note isn't saved.*ACME-SECRET-NOTE/i);
  });

  it("Download on a fee: the draft gets the note, a later one replaces only the text last saved", async () => {
    createInvoiceMutateAsync.mockResolvedValue({ id: "inv-1" });
    mockApiPatch.mockResolvedValue({ data: {} });
    const user = await openSaleWithLine(/^fee or correction \(no products\)$/i);
    await typeNote(user);
    const download = screen.getByRole("button", { name: /^download$/i });
    await user.click(download);
    await waitFor(() => expect(mockApiPatch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(download).toBeEnabled());
    await user.type(screen.getByRole("textbox", { name: "Private note" }), "!");
    await user.click(download);
    await waitFor(() => expect(mockApiPatch).toHaveBeenCalledTimes(2));
    expect(mockApiPatch.mock.calls).toEqual([
      ["/invoices/inv-1/note", { note: "ACME-SECRET-NOTE", expected: null }],
      ["/invoices/inv-1/note", { note: "ACME-SECRET-NOTE!", expected: "ACME-SECRET-NOTE" }],
    ]);
    expect(mockPush).not.toHaveBeenCalled();
  });

  const said = () =>
    mockToast.mock.calls.map((c) => c[0]).filter((t) => /private note isn't saved/i.test(t.title));

  it("the note's own save failed on Download: the button sends what is typed by then, and the form stays", async () => {
    createInvoiceMutateAsync.mockResolvedValue({ id: "inv-1" });
    const user = await openSaleWithLine(/^fee or correction \(no products\)$/i);
    await typeNote(user);
    await user.click(screen.getByRole("button", { name: /^download$/i }));
    await waitFor(() => expect(said()).toHaveLength(1));
    await user.type(screen.getByRole("textbox", { name: "Private note" }), " AND MORE");
    act(() => said()[0].action.onClick());
    await waitFor(() => expect(mockApiPatch).toHaveBeenCalledTimes(2));
    expect(mockApiPatch).toHaveBeenLastCalledWith("/invoices/inv-1/note", {
      note: "ACME-SECRET-NOTE AND MORE",
      expected: null,
    });
    expect(mockPush).not.toHaveBeenCalled();
    await waitFor(() => expect(said()).toHaveLength(2)); // failed again: said again
  });

  it("on the form that message stays until the note is saved or the page is left, and there is only one", async () => {
    createInvoiceMutateAsync.mockResolvedValue({ id: "inv-1" });
    let n = 0;
    mockToast.mockImplementation((t) => (/private note/i.test(t.title) ? `note-${++n}` : "other"));
    const user = await openSaleWithLine(/^fee or correction \(no products\)$/i);
    await typeNote(user);
    const download = screen.getByRole("button", { name: /^download$/i });
    await user.click(download);
    await waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0].duration).toBe(Infinity);
    expect(mockDismiss).not.toHaveBeenCalledWith("note-1");

    await waitFor(() => expect(download).toBeEnabled());
    await user.click(download); // fails again: the new message takes the old one's place
    await waitFor(() => expect(said()).toHaveLength(2));
    expect(mockDismiss).toHaveBeenCalledWith("note-1");

    mockApiPatch.mockResolvedValue({ data: {} });
    act(() => said()[1].action.onClick());
    await waitFor(() => expect(mockApiPatch).toHaveBeenCalledTimes(3));
    expect(mockDismiss).toHaveBeenCalledWith("note-2");
    expect(said()).toHaveLength(2);

    mockApiPatch.mockRejectedValue(new Error("Network Error"));
    await user.type(screen.getByRole("textbox", { name: "Private note" }), "!");
    await waitFor(() => expect(download).toBeEnabled());
    await user.click(download);
    await waitFor(() => expect(said()).toHaveLength(3));
    cleanup(); // the page is left
    expect(mockDismiss).toHaveBeenCalledWith("note-3");
  });

  it("the save fails once the page is left: the message opens the invoice and goes by itself", async () => {
    createInvoiceMutateAsync.mockResolvedValue({ id: "inv-1" });
    let fail = (_: unknown) => {};
    mockApiPatch.mockReturnValue(new Promise((_, no) => (fail = no)));
    const user = await openSaleWithLine(/^fee or correction \(no products\)$/i);
    await typeNote(user);
    await user.click(screen.getByRole("button", { name: /^download$/i }));
    await waitFor(() => expect(mockApiPatch).toHaveBeenCalledTimes(1));
    cleanup();
    fail(new Error("Network Error"));
    await waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0].action.label).toBe("Open invoice");
    expect(said()[0].duration).toBeLessThan(Infinity);
  });

  it("the note's own save failed after the sale: the button opens the invoice", async () => {
    const user = await openSaleWithLine();
    await typeNote(user);
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    act(() => callOpts(0).onSuccess({ id: "inv-1" }));
    await waitFor(() => expect(said()).toHaveLength(1));
    mockPush.mockClear();
    act(() => said()[0].action.onClick());
    expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1");
    expect(mockApiPatch).toHaveBeenCalledTimes(1);
  });

  it("nothing typed: nothing kept and nothing sent", async () => {
    const user = await openSaleWithLine();
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    act(() => callOpts(0).onSuccess({ id: "inv-1" }));
    expect(sessionStorage).toHaveLength(0);
    expect(mockApiPatch).not.toHaveBeenCalled();
  });
});
