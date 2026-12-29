import * as React from "react";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";
import { play, type StoryForm } from "../line-scan-stories.test-kit";

/** W-3302: a scan in a line's own product field on a saved draft bill in Edit. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
let mockCamera = "";
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: ({ onScan }: { onScan: (code: string) => void }) => (
    <button type="button" onClick={() => onScan(mockCamera)}>
      camera
    </button>
  ),
}));

const COLA_LINE = { id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" };
const FREIGHT = { id: "i2", description: "Freight", qty: 1, unitCost: 8, productId: null };
const draft = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 40,
  totalPaid: 0,
  items: [COLA_LINE] as object[],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
const COLA = { id: "p1", name: "Acme Cola", unit: "piece", isActive: true, averageCost: "40" };
const CRATE = {
  id: "p-crate",
  name: "Acme Crate",
  unit: "piece",
  isActive: true,
  unitsPerBox: 24,
  averageCost: "0.50",
  pricePerUnit: "20",
};
const BAG = { id: "p-bag", name: "Acme Bag", unit: "piece", isActive: true, averageCost: "2.5" };
const level = (code: string, ...levels: string[]) => ({ scanMatch: { code, levels } });
const FOUND: Record<string, object> = {
  COLA,
  "100001": COLA,
  "200002": BAG,
  "300003": CRATE,
  CASE: { ...CRATE, ...level("CASE", "BOX") },
  PIECE: { ...CRATE, ...level("PIECE", "UNIT") },
  // Its stored average is really a box cost: 24 x 12.00 is far above the 15.00 a box sells at (W-2135).
  BULK: {
    ...{ ...CRATE, id: "p-bulk", name: "Acme Bulk", averageCost: "12", pricePerUnit: "15" },
    ...level("BULK", "UNIT"),
  },
};

let bill: typeof draft;
/** What the list under a field shows. */
let listed: object[];
/** The lookups that are out, oldest first. */
let answers: Array<() => void>;
const mockPatch = jest.fn();
const mockGet = jest.fn((url: string) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  const code = /^\/products\/barcode\/(.+)$/.exec(url)?.[1];
  if (code)
    return new Promise((resolve, reject) =>
      answers.push(() =>
        FOUND[code] ? resolve({ data: FOUND[code] }) : reject({ response: { status: 404 } }),
      ),
    );
  return Promise.resolve({ data: url.startsWith("/products") ? { data: listed } : [] });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));
beforeEach(() => {
  answers = [];
  listed = [];
  mockPatch.mockReset().mockImplementation(() => Promise.resolve({ data: bill }));
});

const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));
const button = (name: RegExp) => screen.getByRole("button", { name });
async function edit(...items: object[]) {
  bill = { ...draft, items };
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
}
/** As a scanner does it: each character lands at the cursor (over a selection), then Enter. */
function scan(input: HTMLInputElement, code: string) {
  if (document.activeElement !== input) act(() => input.focus());
  for (const key of code) {
    const [from, to] = [input.selectionStart ?? 0, input.selectionEnd ?? 0];
    const { value } = input;
    fireEvent.change(input, { target: { value: value.slice(0, from) + key + value.slice(to) } });
    input.setSelectionRange(from + 1, from + 1);
  }
  fireEvent.keyDown(input, { key: "Enter" });
}
/** The next `n` lookups answer at the same moment (all of them when not said). */
async function answer(n = answers.length) {
  answers.splice(0, n).forEach((a) => a());
  await settle();
}
const cola = () => screen.getByDisplayValue<HTMLInputElement>("Acme Cola");
const pressSave = () => fireEvent.click(button(/save changes/i));
const lines = () =>
  mockPatch.mock.calls[0][1].items.map(
    (i: { id?: string; productId?: string; qty: number; unitCost: number; packSize?: number }) =>
      `${i.id ?? "new"} ${i.productId} ${i.qty} x ${i.unitCost}${i.packSize ? ` pack ${i.packSize}` : ""}`,
  );
async function saved() {
  pressSave();
  await settle();
  expect(mockPatch).toHaveBeenCalledTimes(1);
  return lines();
}
const COLA_1 = "i1 p1 1 x 40";
const CRATE_1 = "new p-crate 1 x 12 pack 24";

it("another product's code leaves the line and adds its own", async () => {
  await edit(COLA_LINE);
  scan(cola(), "CASE");
  await answer();
  expect(screen.getByText("Added Acme Crate")).toBeVisible();
  expect(cola()).toHaveFocus();
  expect(screen.queryByText("No matches.")).toBeNull(); // its list is shut
  expect(await saved()).toEqual([COLA_1, CRATE_1]);
});

it("the line's own code twice, faster than the answers, counts both", async () => {
  await edit(COLA_LINE);
  const field = cola();
  scan(field, "COLA");
  scan(field, "COLA");
  await answer();
  expect(await saved()).toEqual(["i1 p1 3 x 40"]);
});

it("scans one after the other, each answered, are read whole", async () => {
  await edit(COLA_LINE);
  const field = cola();
  for (const code of ["COLA", "CASE", "COLA"]) {
    scan(field, code);
    await answer();
  }
  expect(await saved()).toEqual(["i1 p1 3 x 40", CRATE_1]);
});

it("the first of two fast codes unknown: it is named, the second counts", async () => {
  await edit(COLA_LINE);
  const field = cola();
  scan(field, "NO-SUCH");
  scan(field, "CASE");
  await answer();
  expect(screen.getByText(/NO-SUCH/)).toBeInTheDocument();
  expect(await saved()).toEqual([COLA_1, CRATE_1]);
});

it("a line without a product takes the code and keeps its cost", async () => {
  await edit(FREIGHT);
  scan(screen.getByPlaceholderText<HTMLInputElement>(/Search products/), "CASE");
  await answer();
  expect(await saved()).toEqual(["i2 p-crate 1 x 8"]);
});

it("two fast codes in a line without a product are both on the bill", async () => {
  await edit(FREIGHT);
  const field = screen.getByPlaceholderText<HTMLInputElement>(/Search products/);
  scan(field, "COLA");
  scan(field, "CASE");
  await answer();
  expect(await saved()).toEqual(["i2 p1 1 x 8", CRATE_1]); // the first one takes the line
});

it("a piece code in an added line is one piece", async () => {
  await edit(COLA_LINE);
  fireEvent.click(button(/add item/i));
  scan(screen.getByPlaceholderText<HTMLInputElement>(/Search products/), "PIECE");
  await answer();
  expect(await saved()).toEqual([COLA_1, "new p-crate 1 x 0.5"]);
});

it("a piece code whose stored average is a box cost: the cost is left to type", async () => {
  await edit(COLA_LINE);
  fireEvent.click(button(/add item/i));
  scan(screen.getByPlaceholderText<HTMLInputElement>(/Search products/), "BULK");
  await answer();
  expect(screen.getByDisplayValue("Acme Bulk")).toBeInTheDocument();
  pressSave();
  await settle();
  expect(mockPatch).not.toHaveBeenCalled();
});

describe("one scan counts once", () => {
  const enter = () => fireEvent.keyDown(document.activeElement!, { key: "Enter" });
  const wait = (ms: number) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
  /** A code scanned in an added line, its answer still out. */
  async function scanAdded() {
    await edit(COLA_LINE);
    fireEvent.click(button(/add item/i));
    scan(screen.getByPlaceholderText<HTMLInputElement>(/Search products/), "CASE");
  }

  it("the scanned product tapped in the open list before the answer", async () => {
    listed = [CRATE];
    await scanAdded();
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Crate/ }));
    await answer();
    expect(await saved()).toEqual([COLA_1, CRATE_1]);
  });

  it("its name typed over the code and the product tapped, then the answer", async () => {
    listed = [CRATE];
    await scanAdded();
    fireEvent.change(document.activeElement!, { target: { value: "Crate" } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Crate/ }));
    await answer();
    expect(await saved()).toEqual([COLA_1, CRATE_1]);
  });

  it("tapped, then Save at once: it does not wait for a lookup nobody needs", async () => {
    listed = [CRATE];
    await scanAdded();
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Crate/ }));
    await settle();
    expect(await saved()).toEqual([COLA_1, CRATE_1]);
  });

  it("the scanned line removed before the answer: its scan goes with it", async () => {
    await scanAdded();
    fireEvent.click(screen.getAllByTitle("Remove line")[1]);
    await answer();
    expect(await saved()).toEqual([COLA_1]);
  });

  it("a line above removed: the product lands in the scanned line", async () => {
    await edit(COLA_LINE, FREIGHT);
    scan(screen.getByPlaceholderText<HTMLInputElement>(/Search products/), "CASE");
    fireEvent.click(screen.getAllByTitle("Remove line")[0]);
    await answer();
    expect(await saved()).toEqual(["i2 p-crate 1 x 8"]);
  });

  it.each([0, 400])("Enter twice in an added line, %i ms apart", async (ms) => {
    listed = [COLA]; // Enter must not pick the first row either
    await scanAdded();
    await wait(ms);
    enter();
    await answer();
    expect(await saved()).toEqual([COLA_1, CRATE_1]);
  });

  it("Enter twice, the line's own code", async () => {
    await edit(COLA_LINE);
    scan(cola(), "COLA");
    enter();
    await answer();
    expect(await saved()).toEqual(["i1 p1 2 x 40"]);
  });

  it("Escape ends the lookup: nothing is added", async () => {
    await edit(COLA_LINE);
    scan(cola(), "CASE");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await answer();
    expect(await saved()).toEqual([COLA_1]);
  });

  it("the same code scanned twice, fast, in an added line is 2", async () => {
    await scanAdded();
    scan(document.activeElement as HTMLInputElement, "CASE");
    await answer();
    expect(await saved()).toEqual([COLA_1, "new p-crate 2 x 12 pack 24"]);
  });
});

it("Save with a line's lookup out waits, then sends once with it", async () => {
  await edit(COLA_LINE);
  scan(cola(), "CASE");
  pressSave();
  await settle();
  expect(mockPatch).not.toHaveBeenCalled();
  expect(button(/save changes/i)).toBeDisabled();
  await answer();
  expect(mockPatch).toHaveBeenCalledTimes(1);
  expect(lines()).toEqual([COLA_1, CRATE_1]);
});

it("Save with an unknown code out in a line stays in Edit and says so; Save again sends", async () => {
  await edit(COLA_LINE);
  scan(cola(), "NO-SUCH");
  pressSave();
  await answer();
  expect(mockPatch).not.toHaveBeenCalled();
  expect(screen.getByText(/The bill isn't saved yet/)).toBeInTheDocument();
  expect(await saved()).toEqual([COLA_1]);
});

it("an answer to a cancelled edit is not on the next one", async () => {
  await edit(COLA_LINE);
  scan(cola(), "CASE");
  fireEvent.click(button(/^cancel$/i));
  fireEvent.click(button(/^edit$/i));
  await answer();
  expect(await saved()).toEqual([COLA_1]);
});

it("the box's camera counts, and the cursor stays out of the box", async () => {
  mockCamera = "CASE";
  await edit(COLA_LINE);
  button(/^camera$/).focus();
  fireEvent.click(button(/^camera$/));
  await answer();
  await act(() => new Promise<void>((done) => setTimeout(done, 80)));
  expect(screen.getByPlaceholderText(/Scan barcode/)).not.toHaveFocus();
  expect(await saved()).toEqual([COLA_1, CRATE_1]);
});

describe("random stories: as with answers at once, or the person's own later act wins", () => {
  const PRODUCTS = { Cola: COLA, Bag: BAG, Crate: CRATE };
  const row = (at: number) =>
    document.getElementById(`vb-edit-pack-${at}`)!.closest<HTMLElement>(".grid")!;
  const field = (at: number) => row(at).querySelector<HTMLInputElement>("input")!;
  const form: StoryForm = {
    async open(start) {
      listed = Object.values(PRODUCTS);
      await edit(
        ...start.map((line, i) =>
          line
            ? { ...COLA_LINE, id: `i${i}`, qty: line.qty, productId: PRODUCTS[line.name].id }
            : { ...FREIGHT, id: `i${i}` },
        ),
      );
    },
    scan: (at, code) =>
      scan(at === "box" ? screen.getByPlaceholderText(/Scan barcode/) : field(at), code),
    async answer(n) {
      answers[n]();
      await settle();
    },
    bin: (at) => void fireEvent.click(within(row(at)).getByTitle("Remove line")),
    async pick(at, name, typed) {
      fireEvent.focus(field(at));
      if (typed) fireEvent.change(field(at), { target: { value: name } });
      const own = () =>
        within(document.getElementById(field(at).getAttribute("aria-controls")!)!).getByRole(
          "option",
          { name: new RegExp(`Acme ${name}`) },
        );
      await waitFor(own);
      fireEvent.mouseDown(own());
    },
    filled: (at) => !within(row(at)).queryByPlaceholderText("Description"),
    async totals() {
      pressSave();
      await settle();
      const items: Array<{ productId?: string; qty: number }> = mockPatch.mock.calls[0][1].items;
      return Object.values(PRODUCTS)
        .map(({ id }) => items.reduce((sum, i) => (i.productId === id ? sum + i.qty : sum), 0))
        .map((sum, i) => `${Object.keys(PRODUCTS)[i]} ${sum}`);
    },
  };
  const again = () => {
    cleanup();
    answers = [];
    mockPatch.mockClear();
  };
  const seeds = Array.from({ length: Number(process.env.SCAN_STORIES ?? 15) }, (_, i) => i + 1);

  it.each(seeds)(
    "story %i",
    async (seed) => {
      const { story, got, right } = await play(form, seed, again);
      expect({ story, bill: got }).toEqual({ story, bill: right });
    },
    20_000,
  );
});
