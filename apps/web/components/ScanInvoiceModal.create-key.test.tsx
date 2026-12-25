import * as React from "react";
import { fireEvent, screen, waitFor, renderWithProviders } from "@/test-utils/render";

/** W-3004: the scan window's bill and expense carry one Idempotency-Key per try. */

const mockScan = jest.fn();
const mockPost = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OWNER" } }),
}));
jest.mock("@/lib/api/invoice-scan", () => ({
  ...jest.requireActual("@/lib/api/invoice-scan"),
  scanInvoice: (...a: unknown[]) => mockScan(...a),
}));
jest.mock("@/lib/api/inventory", () => ({
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [], isLoading: false, isError: false }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: [] })),
    post: (...a: unknown[]) => mockPost(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
  },
}));
jest.mock("@/lib/scan-invoice-tenant-dates", () => ({ useFillTenantDates: () => undefined }));
jest.mock("./SupplierSelect", () => ({ SupplierSelect: () => null }));
jest.mock("./SearchableProductPicker", () => ({ SearchableProductPicker: () => null }));
jest.mock("./ProductCreateModal", () => ({ ProductCreateModal: () => null }));
jest.mock("@/components/PdfPreview", () => ({
  PDF_PREVIEW_UNAVAILABLE: "x",
  PdfPreview: () => null,
}));

import { ScanInvoiceModal } from "./ScanInvoiceModal";

const saves = () => mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
const keys = () => saves().map((c) => c[2]?.headers?.["Idempotency-Key"]);
const create = () =>
  screen.getAllByRole("button").find((b) => /^\s*Create/.test(b.textContent ?? "")) as HTMLElement;

beforeAll(() => {
  (URL as any).createObjectURL = jest.fn(() => "blob:x");
  (URL as any).revokeObjectURL = jest.fn();
});
beforeEach(() => {
  jest.clearAllMocks();
  window.confirm = () => true;
  mockPatch.mockResolvedValue({ data: {} });
  mockScan.mockResolvedValue({
    supplier: "Acme Supply",
    invoiceNumber: "A-1",
    invoiceDate: "2026-12-01",
    dueDate: "2026-12-31",
    items: [{ extractedName: "Acme Cola", qty: 1, unitCost: 3, lineTotal: 3, confidence: "high" }],
  });
});

async function openReview() {
  const onClose = jest.fn();
  const { container } = renderWithProviders(<ScanInvoiceModal open onClose={onClose} />);
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
    target: { files: [new File(["x"], "inv.png", { type: "image/png" })] },
  });
  await screen.findByDisplayValue("Acme Cola");
  return onClose;
}
async function press(times: number) {
  await waitFor(() => expect(create()).toBeEnabled());
  fireEvent.click(create());
  await waitFor(() => expect(saves()).toHaveLength(times));
  await new Promise((r) => setTimeout(r, 0));
}
const answer = (...answers: Array<() => Promise<unknown>>) =>
  mockPost.mockImplementation((url: string) =>
    url === "/vendor-bills"
      ? (answers.shift() as () => Promise<unknown>)()
      : Promise.resolve({ data: { duplicate: null } }),
  );
const lost = () => Promise.reject(new Error("timeout"));

it("keeps the key after a lost answer and does not receive an already received bill again", async () => {
  answer(lost, async () => ({ data: { id: "b1", status: "RECEIVED", replayed: true } }));
  const onClose = await openReview();
  await press(1);
  await press(2);
  expect(keys()[0]).toBeTruthy();
  expect(keys()[1]).toBe(keys()[0]);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(mockPatch).not.toHaveBeenCalled();
});

it("receives a replayed bill that is still a draft", async () => {
  answer(async () => ({ data: { id: "b1", status: "DRAFT", replayed: true } }));
  await openReview();
  await press(1);
  await waitFor(() =>
    expect(
      mockPatch.mock.calls.length + mockPost.mock.calls.filter((c) => /receive/.test(c[0])).length,
    ).toBe(1),
  );
});

it("says the first try was saved and links it", async () => {
  answer(lost, () =>
    Promise.reject(
      Object.assign(new Error("x"), {
        response: { status: 409, data: { code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: "b7" } },
      }),
    ),
  );
  await openReview();
  await press(1);
  await press(2);
  expect(await screen.findByRole("link", { name: /saved bill/i })).toHaveAttribute(
    "href",
    "/vendor-bills/b7",
  );
});

it("after 'deleted since', one press sends the same values under a new key", async () => {
  const removed = () =>
    Promise.reject(
      Object.assign(new Error("x"), {
        response: { status: 410, data: { code: "VENDOR_BILL_REPLAY_TARGET_REMOVED" } },
      }),
    );
  answer(removed, removed);
  await openReview();
  await press(1);
  expect(await screen.findByText(/Press the button again/, { selector: "p" })).toBeInTheDocument();
  await press(2);
  expect(keys()[1]).not.toBe(keys()[0]);
  expect(saves()[1][1]).toEqual(saves()[0][1]);
});
