/**
 * W-1481 BETA row 1: in the real Create purchase order window, with the real hooks and the tracked-categories read
 * still loading when "Create product" is pressed, the question's No leaves the scanned code in the SKU field.
 */
import * as React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";

jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast: jest.fn() }) };
});
jest.mock("@/lib/api/inventory", () => ({
  useCreatePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useStockPositions: () => ({
    data: new Map(),
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
}));
let releaseTracked: () => void = () => undefined;
const mockGet = jest.fn((url: string) => {
  if (url === "/tracked-categories")
    return new Promise((res) => {
      releaseTracked = () => res({ data: [{ id: "t1", name: "Beer", active: true }] });
    });
  return Promise.resolve({ data: { data: [] } });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn(),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  },
}));
const mockResolve = jest.fn();
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: (...a: unknown[]) => mockResolve(...a),
}));
jest.mock("@/lib/scan-cue", () => ({ playScanCue: jest.fn(), unlockScanCue: jest.fn() }));

it("tracked read pending, then answered: question, No, and the SKU field holds the scanned code", async () => {
  mockResolve.mockResolvedValueOnce({ notFound: true });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CreatePOModal
        suppliers={[{ id: "s1", name: "Acme Supply", isActive: true }] as any}
        products={[{ id: "w", name: "Widget", sku: "W-1", unitsPerBox: null }] as any}
        onClose={jest.fn()}
      />
    </QueryClientProvider>,
  );
  const bar = screen.getByLabelText("Scan or type to add items");
  fireEvent.change(bar, { target: { value: "ACME-UNKNOWN-0001" } });
  fireEvent.keyDown(bar, { key: "Enter" });
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  await screen.findByText("Checking categories…");
  await act(async () => releaseTracked());
  fireEvent.click(await screen.findByRole("button", { name: "No" }));
  const sku = (await screen.findByPlaceholderText("Scan or type")) as HTMLInputElement;
  expect(sku.value).toBe("ACME-UNKNOWN-0001");
});
