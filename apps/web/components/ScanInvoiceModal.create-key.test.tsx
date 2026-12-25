import * as React from "react";
import { fireEvent, screen, waitFor, renderWithProviders } from "@/test-utils/render";

/** W-3004: the scan window's bill and expense carry one Idempotency-Key per try. */

const mockScan = jest.fn();
const mockPost = jest.fn();
const mockPatch = jest.fn();
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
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
    get: jest.fn(async (url: string) => ({
      data: url.includes("categor") ? [{ id: "c1", name: "Fuel" }] : [],
    })),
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
const receives = () => mockPost.mock.calls.filter((c) => /\/receive$/.test(c[0]));
const spends = () => mockPost.mock.calls.filter((c) => c[0] === "/bookkeeping/expenses");
const keyOf = (c: any[]) => c[2]?.headers?.["Idempotency-Key"];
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
  await new Promise((r) => setTimeout(r, 50)); // the expense categories load before the scan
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
  answer(lost, async () => ({
    data: { id: "b1", status: "RECEIVED", receivedDate: "2026-12-01", replayed: true },
  }));
  const onClose = await openReview();
  await press(1);
  await press(2);
  expect(keys()[0]).toBeTruthy();
  expect(keys()[1]).toBe(keys()[0]);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(receives()).toHaveLength(0);
});

it("receives a replayed bill that is still a draft", async () => {
  answer(async () => ({ data: { id: "b1", status: "DRAFT", replayed: true } }));
  await openReview();
  await press(1);
  await waitFor(() => expect(receives()).toHaveLength(1));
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
  expect(await screen.findByText(/Save again/, { selector: "p" })).toBeInTheDocument();
  await press(2);
  expect(keys()[1]).not.toBe(keys()[0]);
  expect(saves()[1][1]).toEqual(saves()[0][1]);
});

it("receives a replayed bill that was only paid on: it is not received yet", async () => {
  answer(async () => ({
    data: { id: "b1", status: "PARTIAL", receivedDate: null, replayed: true },
  }));
  await openReview();
  await press(1);
  await waitFor(() => expect(receives()).toHaveLength(1));
});

const taken = () =>
  Promise.reject(
    Object.assign(new Error("x"), {
      response: { status: 409, data: { code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: "b7" } },
    }),
  );
const saved = async () => ({ data: { id: "b2", status: "DRAFT" } });
const anyway = () => fireEvent.click(screen.getByRole("button", { name: "Create anyway" }));
const said = () => JSON.stringify(mockToast.mock.calls);

it("an invoice the first try saved is 'already in the system': Skip and Create anyway", async () => {
  answer(lost, taken, lost, saved);
  const onClose = await openReview();
  await press(1);
  mockToast.mockClear();
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  expect(screen.getByRole("button", { name: "Skip this invoice" })).toBeInTheDocument();
  expect(said()).not.toMatch(/click Create again/);
  expect(said()).toMatch(/already recorded/);
  anyway();
  await press(3);
  await press(4); // its own answer was lost: the same second bill
  expect(keys()[2]).not.toBe(keys()[0]);
  expect(keys()[3]).toBe(keys()[2]);
  expect(saves()[3][1]).toMatchObject({ allowDuplicate: true });
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("Skip drops a saved first try from the batch", async () => {
  answer(lost, taken);
  await openReview();
  await press(1);
  await press(2);
  fireEvent.click(await screen.findByRole("button", { name: "Skip this invoice" }));
  expect(screen.getByTestId("duplicate-skipped")).toBeInTheDocument();
});

/** "Both" mode with an expense category picked. */
async function openBoth() {
  mockScan.mockResolvedValue({
    supplier: "Acme Supply",
    invoiceNumber: "A-1",
    invoiceDate: "2026-12-01",
    total: 3,
    expenseCategory: "Fuel",
    items: [{ extractedName: "Acme Cola", qty: 1, unitCost: 3, lineTotal: 3, confidence: "high" }],
  });
  const onClose = await openReview();
  fireEvent.click(screen.getByRole("button", { name: /Both/ }));
  return onClose;
}
const route = (bill: () => Promise<unknown>, expense: () => Promise<unknown>) =>
  mockPost.mockImplementation((url: string) =>
    url === "/vendor-bills"
      ? bill()
      : url === "/bookkeeping/expenses"
        ? expense()
        : Promise.resolve({ data: { duplicate: null } }),
  );
const expenseSaved = async () => ({ data: { id: "e1" } });

it("Both, bill saved by the first try: switching to Expense sends the expense", async () => {
  route(() => (saves().length === 1 ? lost() : taken()), expenseSaved);
  const onClose = await openBoth();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  fireEvent.click(screen.getByRole("button", { name: /^Expense/ }));
  fireEvent.click(screen.getByRole("button", { name: "Record expense" }));
  await waitFor(() => expect(spends()).toHaveLength(1));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("the scanned expense keeps its own key after a lost answer", async () => {
  route(saved, () => (spends().length === 1 ? lost() : expenseSaved()));
  const onClose = await openBoth();
  await press(1);
  await waitFor(() => expect(create()).toBeEnabled());
  fireEvent.click(create());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(keyOf(spends()[0])).toBeTruthy();
  expect(keyOf(spends()[1])).toBe(keyOf(spends()[0]));
  expect(keyOf(spends()[0])).not.toBe(keys()[0]);
});

it("a changed scanned expense the first try saved can still be saved: Create anyway", async () => {
  const conflict = () =>
    Promise.reject(
      Object.assign(new Error("x"), {
        response: { status: 409, data: { code: "EXPENSE_KEY_CONFLICT", savedExpenseId: "e7" } },
      }),
    );
  route(saved, () =>
    spends().length === 1 ? lost() : spends().length === 2 ? conflict() : expenseSaved(),
  );
  const onClose = await openBoth();
  await press(1);
  for (const n of [1, 2]) {
    await waitFor(() => expect(spends()).toHaveLength(n));
    await waitFor(() => expect(create()).toBeEnabled());
    if (n === 1) fireEvent.click(create());
  }
  await screen.findByRole("link", { name: "See your expenses" });
  expect(said()).toMatch(/open the existing record,/);
  anyway();
  await waitFor(() => expect(create()).toBeEnabled());
  fireEvent.click(create());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(keyOf(spends()[2])).not.toBe(keyOf(spends()[0]));
  expect(saves()).toHaveLength(1);
});

it("two scanned invoices, both answers lost, both again: two bills, keys never mixed", async () => {
  const scan = (n: string) => ({
    supplier: "Acme Supply",
    invoiceNumber: n,
    invoiceDate: "2026-12-01",
    items: [{ extractedName: `Acme ${n}`, qty: 1, unitCost: 3, lineTotal: 3, confidence: "high" }],
  });
  mockScan.mockReset();
  mockScan.mockResolvedValueOnce(scan("A-1")).mockResolvedValueOnce(scan("A-2"));
  answer(lost, lost, lost, lost);
  const { container } = renderWithProviders(<ScanInvoiceModal open onClose={jest.fn()} />);
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
    target: {
      files: ["a.pdf", "b.pdf"].map((n) => new File([n], n, { type: "application/pdf" })),
    },
  });
  await screen.findByDisplayValue("Acme A-1");
  await waitFor(() => expect(mockScan).toHaveBeenCalledTimes(2));
  await press(2);
  await press(4);
  const [a, b, a2, b2] = keys();
  expect(a).not.toBe(b);
  expect([a2, b2]).toEqual([a, b]);
});

/** A stored scan, which the server lets back only one live bill. */
const stored = () =>
  mockScan.mockResolvedValue({
    scanId: "scan1",
    supplier: "Acme Supply",
    invoiceNumber: "A-1",
    invoiceDate: "2026-12-01",
    items: [{ extractedName: "Acme Cola", qty: 1, unitCost: 3, lineTotal: 3, confidence: "high" }],
  });
const bodies = () => saves().map((c) => c[1] as { scanId?: string; allowDuplicate?: boolean });

it("Create anyway after a saved first try leaves the stored scan with the first bill", async () => {
  stored();
  answer(lost, taken, saved);
  const onClose = await openReview();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  anyway();
  await press(3);
  expect(bodies()[0].scanId).toBe("scan1");
  expect(bodies()[2]).toMatchObject({ allowDuplicate: true });
  expect(bodies()[2].scanId).toBeUndefined();
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("says a second bill is switched on; Undo brings the notice and the scan back", async () => {
  stored();
  answer(lost, taken, taken);
  await openReview();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  anyway();
  expect(screen.getByTestId("duplicate-override")).toHaveTextContent(
    "Recording a second bill anyway",
  );
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.queryByTestId("duplicate-override")).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: /saved bill/i })).toBeInTheDocument();
  anyway();
  fireEvent.change(screen.getByPlaceholderText(/From the invoice/), { target: { value: "A-2" } });
  await press(3); // the changed number switched it off: a normal create again
  expect(bodies()[2]).toMatchObject({ scanId: "scan1" });
  expect(bodies()[2].allowDuplicate).toBeUndefined();
});

it("master's own duplicate path still sends the scan", async () => {
  stored();
  const dup = { billId: "b9", billNumber: "BILL-9", totalOwed: 1, resumable: false };
  mockPost.mockImplementation((url: string) =>
    url === "/vendor-bills"
      ? saved()
      : new Promise((r) => setTimeout(() => r({ data: { duplicate: dup } }), 50)),
  );
  await openReview();
  fireEvent.click(await screen.findByRole("button", { name: "Create anyway" }));
  await press(1);
  expect(bodies()[0]).toMatchObject({ scanId: "scan1", allowDuplicate: true });
});

it("a saved first try is left out of the next Create", async () => {
  answer(lost, taken);
  await openReview();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  window.confirm = () => false;
  mockToast.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Create supplier bill" }));
  await waitFor(() => expect(said()).toMatch(/already recorded/));
  expect(saves()).toHaveLength(2);
});

it("Create anyway's own 409 after its lost answer: the next click is a further bill", async () => {
  answer(lost, taken, lost, taken, saved);
  await openReview();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  anyway();
  await press(3);
  fireEvent.change(screen.getByDisplayValue("3"), { target: { value: "4" } });
  await press(4);
  await screen.findByRole("link", { name: /saved bill/i });
  expect(keys()[3]).toBe(keys()[2]);
  anyway();
  await press(5);
  expect(keys()[4]).not.toBe(keys()[3]);
});

/** The number check finds `number` already on a bill; `answers` are the saves. */
const onFile = (number: string, ...answers: Array<() => Promise<unknown>>) =>
  mockPost.mockImplementation((url: string, body: { supplierInvoiceNumber?: string }) =>
    url === "/vendor-bills"
      ? (answers.shift() as () => Promise<unknown>)()
      : new Promise((r) =>
          setTimeout(() => {
            const duplicate = { billId: "b9", billNumber: "BILL-9", totalOwed: 1 };
            r({ data: { duplicate: body?.supplierInvoiceNumber === number ? duplicate : null } });
          }, 50),
        ),
  );
const retype = (value: string) =>
  fireEvent.change(screen.getByPlaceholderText(/From the invoice/), { target: { value } });
const bannerAnyway = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "Create anyway" }, { timeout: 3000 }));

it("after the notice, the duplicate warning's Create anyway still leaves the scan out", async () => {
  stored();
  onFile("A-9", lost, taken, saved);
  await openReview();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  anyway();
  retype("A-9"); // the first bill holds the scan, so sending it would be refused
  await bannerAnyway();
  await press(3);
  expect(bodies()[2]).toMatchObject({ allowDuplicate: true });
  expect(bodies()[2].scanId).toBeUndefined();
});

it("Undo switches the second bill off; the scan still stays with the first", async () => {
  stored();
  onFile("A-9", lost, taken, taken, saved);
  await openReview();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  anyway();
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  fireEvent.click(screen.getByRole("button", { name: /^Supplier bill/ })); // leaves the notice
  await press(3);
  expect(bodies()[2].allowDuplicate).toBeUndefined();
  expect(keys()[2]).toBe(keys()[0]);
  retype("A-9");
  await bannerAnyway();
  await press(4);
  expect(bodies()[3].scanId).toBeUndefined();
});

it("Both: once the second bill is saved, its line and Undo are gone", async () => {
  route(() => (saves().length === 1 ? lost() : saves().length === 2 ? taken() : saved()), lost);
  await openBoth();
  await press(1);
  await press(2);
  await screen.findByRole("link", { name: /saved bill/i });
  anyway();
  expect(screen.getByTestId("duplicate-override")).toBeInTheDocument();
  await waitFor(() => expect(create()).toBeEnabled());
  fireEvent.click(create());
  await waitFor(() => expect(spends()).toHaveLength(1));
  await waitFor(() => expect(create()).toBeEnabled());
  expect(screen.queryByTestId("duplicate-override")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
});

it("W-3070: once the saved bill is linked, no amounts warning and the button keeps its words", async () => {
  mockScan.mockResolvedValue({
    supplier: "Acme Supply",
    supplierId: "s1",
    invoiceNumber: "A-1",
    invoiceDate: "2026-12-01",
    dueDate: "2026-12-31",
    items: [{ extractedName: "Acme Cola", qty: 1, unitCost: 3, lineTotal: 3, confidence: "high" }],
    sameLinesBills: [
      { billId: "b1", number: "BILL-1", date: "2026-11-01", total: 3, supplierId: "s1" },
    ],
  });
  answer(lost, () =>
    Promise.reject(
      Object.assign(new Error("x"), {
        response: { status: 409, data: { code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: "b7" } },
      }),
    ),
  );
  await openReview();
  const footer = () =>
    screen.getByRole("button", { name: /^(Create supplier bill|Create anyway)$/ });
  expect(screen.getByTestId("same-lines-banner")).toBeInTheDocument();
  expect(footer()).toHaveTextContent("Create anyway");
  await press(1); // the answer is lost
  await press(2);
  expect(await screen.findByRole("link", { name: /saved bill/i })).toHaveAttribute(
    "href",
    "/vendor-bills/b7",
  );
  expect(screen.queryByTestId("same-lines-banner")).toBeNull();
  expect(screen.getByRole("button", { name: "Create supplier bill" })).toBeInTheDocument();
  // The notice's own "Create anyway" starts a second bill on purpose: still no amounts warning.
  fireEvent.click(screen.getByRole("button", { name: "Create anyway" }));
  expect(screen.queryByTestId("same-lines-banner")).toBeNull();
  expect(screen.getByRole("button", { name: "Create supplier bill" })).toBeInTheDocument();
});
