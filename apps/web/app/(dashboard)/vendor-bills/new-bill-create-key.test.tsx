import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/** W-3004: New supplier bill sends one Idempotency-Key per try, so a lost answer cannot save twice. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: {} })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [{ id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 }],
    },
  }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const lost = () => Promise.reject(new Error("timeout"));
const fail = (status: number, data: object) =>
  Promise.reject(Object.assign(new Error("x"), { response: { status, data } }));
const saves = () => mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
const keys = () => saves().map((c) => c[2]?.headers?.["Idempotency-Key"]);
const answer = (...answers: Array<() => Promise<unknown>>) =>
  mockPost.mockImplementation((url: string) =>
    url === "/vendor-bills"
      ? (answers.shift() ?? (() => Promise.resolve({ data: { id: "b1" } })))()
      : Promise.resolve({ data: { duplicate: null } }),
  );

beforeEach(() => jest.clearAllMocks());

async function fill() {
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  fireEvent.change(within(dialog).getAllByRole("combobox")[0], { target: { value: "s1" } });
  const [, due] = Array.from(dialog.querySelectorAll('input[type="date"]'));
  fireEvent.change(due, { target: { value: "2026-12-30" } });
  fireEvent.focus(within(dialog).getByPlaceholderText(/Search product/));
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
  return dialog;
}

async function press(dialog: HTMLElement, times: number) {
  fireEvent.click(within(dialog).getByRole("button", { name: "Create bill" }));
  await waitFor(() => expect(saves()).toHaveLength(times));
  await new Promise((r) => setTimeout(r, 0));
}

describe("New supplier bill: one key per try (W-3004)", () => {
  it("sends the same key after a lost answer and after a 500", async () => {
    answer(lost, () => fail(500, {}));
    renderWithProviders(<VendorBillsPage />);
    const dialog = await fill();
    await press(dialog, 1);
    await press(dialog, 2);
    await press(dialog, 3);
    expect(keys()[0]).toBeTruthy();
    expect(new Set(keys()).size).toBe(1);
    expect(saves()[0][1]).not.toHaveProperty("keys");
  });

  it("says the first try was saved, links it, keeps the form and keeps the key", async () => {
    const taken = () => fail(409, { code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: "b7" });
    answer(lost, taken, taken);
    renderWithProviders(<VendorBillsPage />);
    const dialog = await fill();
    await press(dialog, 1);
    fireEvent.change(within(dialog).getByLabelText(/Supplier's invoice no\./), {
      target: { value: "INV-2" },
    });
    await press(dialog, 2);
    expect(await within(dialog).findByRole("link", { name: /saved bill/i })).toHaveAttribute(
      "href",
      "/vendor-bills/b7",
    );
    expect(within(dialog).getByDisplayValue("INV-2")).toBeInTheDocument();
    await press(dialog, 3);
    expect(new Set(keys()).size).toBe(1);
  });

  it("uses a new key after a refusal, after a 410 and for a new form", async () => {
    answer(
      () => fail(400, { message: "no" }),
      () => fail(410, { code: "VENDOR_BILL_REPLAY_TARGET_REMOVED" }),
      lost,
    );
    renderWithProviders(<VendorBillsPage />);
    let dialog = await fill();
    await press(dialog, 1);
    await press(dialog, 2);
    await press(dialog, 3);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    dialog = await fill();
    await press(dialog, 4);
    expect(new Set(keys()).size).toBe(4);
  });

  it("after 'deleted since', one press sends the same values under a new key", async () => {
    answer(() => fail(410, { code: "VENDOR_BILL_REPLAY_TARGET_REMOVED" }));
    renderWithProviders(<VendorBillsPage />);
    const dialog = await fill();
    await press(dialog, 1);
    expect(await within(dialog).findByText(/Press the button again/)).toBeInTheDocument();
    await press(dialog, 2);
    expect(keys()[1]).not.toBe(keys()[0]);
    expect(saves()[1][1]).toEqual(saves()[0][1]);
  });

  it("save anyway on the duplicate warning is a new try", async () => {
    answer(() =>
      fail(409, {
        code: "DUPLICATE_VENDOR_BILL",
        duplicate: { billId: "b9", billNumber: "BILL-9", totalOwed: 1, resumable: false },
      }),
    );
    renderWithProviders(<VendorBillsPage />);
    const dialog = await fill();
    await press(dialog, 1);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Create anyway" }));
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1][1]).toMatchObject({ allowDuplicate: true });
    expect(new Set(keys()).size).toBe(2);
  });
});
