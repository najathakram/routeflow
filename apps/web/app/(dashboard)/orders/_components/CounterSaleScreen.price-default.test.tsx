import * as React from "react";
import { renderWithProviders, screen, waitFor, fireEvent } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { CounterSaleScreen } from "./CounterSaleScreen";
import { installScanClock } from "@/test-utils/scan-clock";

/**
 * W-1042 (SA-1062 MUSTs 9-14a): a new item at the counter. Nothing opens by itself: an unknown scan's miss line and the
 * live list's "No items match." each carry a Create button. A new item needs EDIT_LINE_PRICE and a price above $0; a
 * business with tracked categories is asked "licensed or regulated?" first and Yes stops. Save adds ONE line of 1.
 * The API is mocked at apiClient; the scan ladder, the product create hook and the modal are the real ones.
 */

const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
let mockRole = "TENANT_ADMIN";
let mockDenied: string[] = [];
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u-a", role: mockRole, tenantSlug: "acme" } }),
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
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => ({
    showButton: true,
    opensAsCounter: true,
    offerShipInstead: false,
    capability: { counter: "always" },
    deniedGroups: mockDenied,
  }),
  useCreateCounterSale: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useCounterSaleByKey: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

const TOBACCO = { id: "tc-1", name: "Regulated goods", active: true };
let tracked: Array<Record<string, unknown>> = [];
let created: Record<string, any> | null = null;
let lookupFails = false;
let postError: unknown = null;
const posts: Array<Record<string, unknown>> = [];
const MISS = "200000009999";

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  mockRole = "TENANT_ADMIN";
  mockDenied = [];
  tracked = [];
  created = null;
  lookupFails = false;
  postError = null;
  posts.length = 0;
  (apiClient.get as jest.Mock).mockImplementation(async (url: string, cfg?: any) => {
    if (url === "/settings") return { data: { taxRate: 0 } };
    if (url === "/tracked-categories") return { data: tracked };
    if (url === "/products/categories") return { data: [] };
    if (url.startsWith("/products/barcode/")) {
      if (lookupFails) return Promise.reject({ response: { status: 500 } });
      const code = decodeURIComponent(url.slice("/products/barcode/".length));
      return created && created.sku === code
        ? { data: created }
        : Promise.reject({ response: { status: 404 } });
    }
    if (url === "/products") {
      const code = cfg?.params?.scanCode ?? cfg?.params?.search;
      return { data: { data: created && created.sku === code ? [created] : [] } };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  (apiClient.post as jest.Mock).mockImplementation(async (url: string, body: any) => {
    if (url !== "/products") throw new Error(`unexpected POST ${url}`);
    posts.push(body);
    if (postError) throw postError;
    created = {
      id: "p-new",
      name: body.name,
      sku: body.sku,
      unit: body.unit,
      pricePerUnit: body.pricePerUnit,
      unitsPerBox: null,
      isActive: true,
    };
    return { data: created };
  });
});

const field = () => screen.getByLabelText("Scan or search items") as HTMLInputElement;
const submitScan = (text: string) => {
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.submit(field().closest("form")!);
};
const nameInput = () => screen.getByPlaceholderText("e.g. Sourdough Bread") as HTMLInputElement;
const priceInput = () => screen.getByPlaceholderText("0.00") as HTMLInputElement;
const saveButton = () =>
  screen.getByRole("button", { name: /create product/i }) as HTMLButtonElement;

installScanClock(); // SA-1159: key stamps through the constants, never the wall clock

/** W-1481: the counter's new-item window keeps requiring a price (useCounterNewItem's default stays true). */
it("the counter's New product window still blocks Save until the price is above $0", async () => {
  renderWithProviders(<CounterSaleScreen />);
  submitScan(MISS);
  await screen.findByRole("heading", { name: "New product" });
  fireEvent.change(nameInput(), { target: { value: "Fresh Pie" } });
  expect(saveButton().disabled).toBe(true);
  fireEvent.change(priceInput(), { target: { value: "4.5" } });
  await waitFor(() => expect(saveButton().disabled).toBe(false));
});
