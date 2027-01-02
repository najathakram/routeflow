import * as React from "react";
import { screen, waitFor, fireEvent, within } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { renderTill } from "@/test-utils/render-till";
import { CounterSaleScreen } from "./CounterSaleScreen";

// W-2719: "Total by product" on the counter. Harness from CounterSaleScreen.line-count-chip.test.tsx.
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u-a", tenantSlug: "acme" } }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [] } }),
  useCustomerPrices: () => ({
    data: [],
    isSuccess: true,
    isError: false,
    isFetching: false,
    refetch: jest.fn(),
  }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
const mutateAsync = jest.fn();
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => ({
    showButton: true,
    opensAsCounter: true,
    offerShipInstead: false,
    capability: { counter: "always" },
  }),
  useCreateCounterSale: () => ({ mutateAsync, isPending: false }),
  useCounterSaleByKey: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

const COLA = {
  id: "p-cola",
  name: "Sample Cola",
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
  sku: "200000000001",
  pricePerUnit: 2.5,
  unit: "each",
  unitsPerBox: null,
  isActive: true,
};
const CHIPS = {
  id: "p-chips",
  name: "Sample Chips",
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
  sku: "200000000002",
  pricePerUnit: 4,
  unit: "each",
  unitsPerBox: null,
  isActive: true,
};
// A 24-pack priced 30.00 per case: its case code is one whole case.
const PACK24 = {
  id: "p-pack",
  name: "Sample Cola 24pk",
  sku: "400500600011",
  unitSku: "400500600028",
  pricePerUnit: 30,
  unit: "case",
  unitsPerBox: 24,
  isActive: true,
};

type Handler = () => Promise<unknown> | unknown;
let barcodeFor: Record<string, Handler> = {};
let listFor: Record<string, Handler> = {};
const notFound = () => Promise.reject({ response: { status: 404 } });

let mockSettings: Record<string, unknown> = {};
beforeEach(() => {
  mockSettings = {};
  jest.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  barcodeFor = {};
  listFor = {};
  (apiClient.get as jest.Mock).mockImplementation(async (url: string, cfg?: any) => {
    if (url === "/settings") return { data: { taxRate: 0, ...mockSettings } };
    if (url.startsWith("/products/barcode/")) {
      const code = decodeURIComponent(url.slice("/products/barcode/".length));
      return barcodeFor[code] ? { data: await barcodeFor[code]() } : notFound();
    }
    if (url === "/products") {
      const code = cfg?.params?.scanCode ?? cfg?.params?.search;
      const rows = listFor[code]
        ? await listFor[code]()
        : barcodeFor[code]
          ? [await barcodeFor[code]()] // the fuzzy list also finds an exact code's product
          : [];
      return { data: { data: rows } };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  mutateAsync.mockResolvedValue({
    orderId: "o1",
    orderNumber: "ORD-1",
    invoiceId: "i1",
    invoiceNumber: "INV-1",
    total: 1.25,
    paid: 20,
    balanceDue: 0,
    change: 18.75,
    paymentRecorded: true,
  });
});

const submitScan = (text: string) => {
  const field = screen.getByLabelText("Scan or search items");
  fireEvent.change(field, { target: { value: text } });
  fireEvent.submit(field.closest("form")!);
};
const scan = async (text: string) => {
  submitScan(text);
  await waitFor(() =>
    expect((screen.getByLabelText("Scan or search items") as HTMLInputElement).value).toBe(""),
  );
};
const block = () => screen.queryByRole("region", { name: "Total by product" });

describe("counter: Total by product (W-2719)", () => {
  it("two flavors scanned are one row with the sum, under the lines and outside the sticky bar", async () => {
    barcodeFor["200000000001"] = () => COLA;
    barcodeFor["200000000002"] = () => CHIPS;
    renderTill(<CounterSaleScreen />);
    await scan("200000000001");
    await scan("200000000001");
    await scan("200000000002");
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod3 pcs"));
    expect(screen.getByTestId("counter-checkout-bar")).not.toContainElement(block());
    expect(block()).not.toHaveTextContent("$");
  });

  it("W-4049: each line knows the one above it: the second flavor leaves the family out from sm up", async () => {
    barcodeFor["200000000001"] = () => COLA;
    barcodeFor["200000000002"] = () => CHIPS;
    renderTill(<CounterSaleScreen />);
    await scan("200000000001");
    await scan("200000000002");
    const remove = await screen.findByRole("button", { name: "Remove Acme Pod - Sample Chips" });
    const familyOn = (button: HTMLElement) =>
      within(button.closest("li")!).getByText("Acme Pod", { selector: "[aria-hidden] *" });
    expect(familyOn(remove)).toHaveClass("sm:hidden");
    expect(
      familyOn(screen.getByRole("button", { name: "Remove Acme Pod - Sample Cola" })),
    ).not.toHaveClass("sm:hidden");
  });

  it("W-4049: two products that would read the same show their full names on their lines", async () => {
    const wave = (id: string, name: string, variantName: string) => ({
      ...COLA,
      id,
      name,
      variantName,
      nameIsWhole: true,
      parent: { name: "Acme Wave 5ct" },
    });
    barcodeFor["200000000001"] = () => wave("p-mint", "Acme Wave Mint", "Mint");
    barcodeFor["200000000002"] = () => wave("p-mint5", "Acme Wave Mint 5ct", "Mint");
    barcodeFor["200000000003"] = () => wave("p-mango", "Acme Wave Mango 5ct", "Mango");
    renderTill(<CounterSaleScreen />);
    const shown = () =>
      screen
        .getAllByRole("button", { name: /^Remove Acme/ })
        .map(
          (b) =>
            b.closest("li")!.querySelector('span[title] > [aria-hidden="true"]')?.lastChild
              ?.textContent ?? "full",
        );
    await scan("200000000001");
    await waitFor(() => expect(shown()).toEqual(["Mint"]));
    await scan("200000000002");
    await scan("200000000003");
    await waitFor(() => expect(shown()).toEqual(["full", "full", "Mango"]));
    fireEvent.click(screen.getByRole("button", { name: "Remove Acme Wave Mint 5ct" }));
    await waitFor(() => expect(shown()).toEqual(["Mint", "Mango"]));
  });

  it("the counter unticked: no block", async () => {
    mockSettings = { productTotalsPlaces: ["orders"] };
    barcodeFor["200000000001"] = () => COLA;
    barcodeFor["200000000002"] = () => CHIPS;
    renderTill(<CounterSaleScreen />);
    await scan("200000000001");
    await scan("200000000002");
    await screen.findByTestId("line-count-chip");
    expect(block()).toBeNull();
  });
});
