import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3265: a code scanned into a line of a saved bill lands on that line with its own case size and cost. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 40,
  totalPaid: 0,
  items: [{ id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" }],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
const OTHER = { id: "p-other", name: "Acme Apple", isActive: true };
const SCANNED = {
  id: "p-scan",
  name: "Acme Crate",
  isActive: true,
  unitsPerBox: 24,
  averageCost: "0.50",
  pricePerUnit: "20",
};

const MINTS = { ...SCANNED, id: "p-mints", name: "Acme Mints 100s", unitsPerBox: 6 };
const TAPE = { ...SCANNED, id: "p-tape", name: "Acme Tape", sku: "100" };

const mockPatch = jest.fn();
let listRows: unknown[];
let delay = 0;
const later = (data: unknown) =>
  new Promise<{ data: unknown }>((r) => setTimeout(() => r({ data }), delay));
const notFound = () =>
  new Promise<never>((_r, no) => setTimeout(() => no({ response: { status: 404 } }), delay));
const mockGet = jest.fn((url: string, opts?: { params?: Record<string, string> }) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  if (url === "/products/barcode/012345678905") return later(SCANNED);
  if (url === "/products/barcode/100") return later(TAPE);
  if (url.startsWith("/products/barcode/")) return notFound();
  if (url === "/products" && opts?.params?.scanCode) return later({ data: [] });
  if (url === "/products") return later({ data: listRows });
  return Promise.resolve({ data: [] });
});
beforeEach(() => {
  mockPatch.mockReset().mockResolvedValue({ data: bill });
  listRows = [OTHER];
  delay = 0;
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, o?: { params?: Record<string, string> }) => mockGet(url, o),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

it("scan + Enter on an added line saves the scanned product with its case size and cost", async () => {
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
  fireEvent.click(screen.getByRole("button", { name: /add item/i }));
  const input = screen.getAllByPlaceholderText(/Search products/)[0] as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Acme Apple/ });
  fireEvent.change(input, { target: { value: "012345678905" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(input.value).toBe("Acme Crate"));
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  expect(mockPatch.mock.calls[0][1].items[1]).toMatchObject({
    productId: "p-scan",
    packSize: 24,
    unitCost: 12,
  });
});

const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
async function editing() {
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
}
async function newLine() {
  await editing();
  fireEvent.click(screen.getByRole("button", { name: /add item/i }));
  return screen.getAllByPlaceholderText(/Search products/)[0] as HTMLInputElement;
}
const enter = (input: HTMLInputElement, value: string) => {
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
};
/** Qty 5 on the added line (the second one), and cost 15 when asked. */
function type(cost?: string) {
  const boxes = screen.getAllByRole("spinbutton"); // qty, pack, cost per line
  fireEvent.change(boxes[3], { target: { value: "5" } });
  if (cost) fireEvent.change(boxes[5], { target: { value: cost } });
}
async function save() {
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  return mockPatch.mock.calls[0][1].items;
}

it("Save 100 ms after Enter keeps the product picked by name, not the old line's", async () => {
  delay = 150;
  listRows = [{ ...SCANNED, id: "p-crate" }];
  await editing();
  const input = screen.getByDisplayValue("Acme Cola") as HTMLInputElement;
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "crat" } });
  await screen.findByRole("option", { name: /Acme Crate/ }, { timeout: 2000 });
  enter(input, "crate");
  await wait(100);
  expect((await save())[0]).toMatchObject({ productId: "p-crate" });
});

it("a cost typed during the lookup keeps the case size of the name pick", async () => {
  delay = 300;
  listRows = [{ ...SCANNED, id: "p-crate" }];
  const input = await newLine();
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Acme Crate/ }, { timeout: 2000 });
  enter(input, "crate");
  type("15");
  await wait(800);
  expect((await save())[1]).toMatchObject({
    productId: "p-crate",
    qty: 5,
    unitCost: 15,
    packSize: 24,
  });
});

it.each([
  ["the cost untouched", undefined, 12],
  ["a typed cost", "15", 15],
])(
  "100 takes the mints by name, then the product with code 100 takes the line: %s",
  async (_label, cost, saved) => {
    delay = 150;
    listRows = [MINTS];
    const input = await newLine();
    fireEvent.focus(input);
    await screen.findByRole("option", { name: /Mints/ }, { timeout: 2000 });
    enter(input, "100");
    expect(input.value).toBe("Acme Mints 100s");
    type(cost);
    await waitFor(() => expect(input.value).toBe("Acme Tape"));
    expect((await save())[1]).toMatchObject({
      productId: "p-tape",
      qty: 5,
      unitCost: saved,
      packSize: 24,
    });
  },
);

it("a swap on a saved line with no case size changes only the product", async () => {
  delay = 150;
  listRows = [{ ...MINTS, unitsPerBox: null }];
  await editing();
  const input = screen.getByDisplayValue("Acme Cola") as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Mints/ }, { timeout: 2000 });
  enter(input, "100");
  await waitFor(() => expect(input.value).toBe("Acme Tape"));
  const line = (await save())[0];
  expect(line).toMatchObject({ productId: "p-tape", qty: 1, unitCost: 40 });
  expect(line.packSize).toBeUndefined();
});

it("a saved line whose cost happens to equal the first product's cost keeps its blank case size", async () => {
  delay = 150;
  listRows = [{ ...MINTS, unitsPerBox: null, averageCost: "40" }];
  await editing();
  const input = screen.getByDisplayValue("Acme Cola") as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Mints/ }, { timeout: 2000 });
  enter(input, "100");
  await waitFor(() => expect(input.value).toBe("Acme Tape"));
  const line = (await save())[0];
  expect(line).toMatchObject({ productId: "p-tape", unitCost: 40 });
  expect(line.packSize).toBeUndefined();
});
