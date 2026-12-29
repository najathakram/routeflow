/** @jest-environment jsdom */
// W-3087: a duplicate with no invoice number is only a guess, so its row can be freed.
import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import BatchImportPage from "./page";

const mockResolve = jest.fn();
let mockItems: Record<string, unknown>[] = [];
let mockBatches: Record<string, unknown>[] = [{ id: "b1", status: "READY" }];

jest.mock("@routeflow/ui/web", () => ({
  useToast: () => ({ toast: jest.fn() }),
  cn: (...c: unknown[]) => c.filter(Boolean).join(" "),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/BatchItemReviewModal", () => ({ BatchItemReviewModal: () => null }));
jest.mock("@/lib/api/batch-import", () => ({
  useBatches: () => ({ data: mockBatches }),
  useBatch: () => ({ data: { batch: { id: "b1", dupeCount: 1 }, items: mockItems } }),
  useCreateBatch: () => ({}),
  useScanFile: () => ({}),
  useResolveItem: () => ({ mutate: mockResolve, isPending: false }),
  usePostBatch: () => ({ isPending: false }),
}));

const row = (invoiceNumber: string | null, canDismiss = invoiceNumber === null) => ({
  id: "i1",
  status: "DUPLICATE",
  supplierName: "Acme Foods",
  invoiceNumber,
  total: "10.00",
  canDismiss,
  unreviewedLines: 0,
  supplierUnresolved: false,
});

beforeEach(() => mockResolve.mockClear());

it("offers Not a duplicate on a guess, says what happens next, and frees the row", () => {
  mockItems = [row(null)];
  render(<BatchImportPage />);
  expect(screen.getByText(/If it is a separate one, choose Not a duplicate/)).toBeInTheDocument();
  expect(screen.queryByText(/matches an existing bill/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Not a duplicate" }));
  expect(mockResolve).toHaveBeenCalledWith({ batchId: "b1", itemId: "i1" });
});

it("keeps a match by invoice number closed", () => {
  mockItems = [row("A-1")];
  render(<BatchImportPage />);
  expect(screen.getByText(/matches an existing bill/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Not a duplicate" })).not.toBeInTheDocument();
});

it("names the bill, and offers the button for a numbered row read from a bill's notes", () => {
  mockItems = [{ ...row("A-1", true), duplicateBillNumber: "BILL-7" }];
  render(<BatchImportPage />);
  expect(screen.getByText(/looks like bill BILL-7\. If it is a separate one/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Not a duplicate" })).toBeInTheDocument();
});

it("names the bill on a closed row too", () => {
  mockItems = [{ ...row("A-1"), duplicateBillNumber: "BILL-7" }];
  render(<BatchImportPage />);
  expect(screen.getByText(/matches bill BILL-7/)).toBeInTheDocument();
});

it("says on a Clean row why its last post did not go through", () => {
  mockItems = [
    { ...row("A-1"), status: "CLEAN", errorMessage: "Post it again to make a new one." },
  ];
  render(<BatchImportPage />);
  expect(screen.getByText(/Post it again to make a new one\./)).toBeInTheDocument();
});

it.each([
  ["Clean rows left: offered again", 1, true],
  ["nothing left to post: not opened", 0, false],
])("a partly posted batch on another computer (W-3478), %s", (_name, cleanCount, offered) => {
  localStorage.clear();
  mockBatches = [{ id: "b1", status: "PARTIALLY_POSTED", cleanCount }];
  mockItems = [{ ...row("A-1"), status: "CLEAN" }];
  render(<BatchImportPage />);
  expect(!!screen.queryByText(/Acme Foods/)).toBe(offered);
});

it("a stopped batch opens before an older one that is still ready (W-3478)", () => {
  localStorage.clear();
  mockBatches = [
    { id: "stopped", status: "PARTIALLY_POSTED", cleanCount: 38 },
    { id: "older", status: "READY", cleanCount: 0 },
  ];
  render(<BatchImportPage />);
  expect(localStorage.getItem("rf:batch-import:active-batch-id")).toBe("stopped");
});
