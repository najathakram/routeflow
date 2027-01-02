import { act, createEvent, fireEvent, waitFor, within } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3341: a saved draft bill in Edit has New bill's scan box; Save waits for a lookup that is still out. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const COLA_LINE = { id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" };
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
// 24 a case at 0.50 a piece: 12.00 a case.
const CRATE = {
  id: "p-crate",
  name: "Acme Crate",
  unit: "piece",
  isActive: true,
  unitsPerBox: 24,
  averageCost: "0.50",
  pricePerUnit: "20",
};
const level = (code: string, ...levels: string[]) => ({ scanMatch: { code, levels } });
const FOUND: Record<string, object> = {
  COLA,
  CASE: { ...CRATE, ...level("CASE", "BOX") },
  PIECE: { ...CRATE, ...level("PIECE", "UNIT") },
  "733000000011": COLA,
  "1042": { ...CRATE, ...level("1042", "BOX") },
  "1099": { ...CRATE, id: "p-free", averageCost: null },
  "733000": { ...CRATE, ...level("733000", "BOX") },
  "733000000028": { ...CRATE, ...level("733000000028", "BOX") },
};

let bill: typeof draft;
let near: object[];
/** The lookups that are out, oldest first. */
let answers: Array<() => void>;
let down: string; // a code whose lookup fails
let lag: ((code: string) => number) | null; // a lookup answers by itself after so many ms
const mockPatch = jest.fn();
type GetOpts = { params?: Record<string, string>; timeout?: number };
const mockGet = jest.fn((url: string, opts?: GetOpts) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  const code = /^\/products\/barcode\/(.+)$/.exec(url)?.[1];
  // As axios: without a deadline it waits for ever.
  if (code === "DEAD")
    return new Promise(
      (_ok, no) => opts?.timeout && setTimeout(() => no(new Error("timeout")), opts.timeout),
    );
  if (code)
    return new Promise((resolve, reject) => {
      const reply = () =>
        FOUND[code] && code !== down
          ? resolve({ data: FOUND[code] })
          : reject({ response: { status: code === down ? 500 : 404 } });
      if (lag) setTimeout(reply, lag(code));
      else answers.push(reply);
    });
  if ((opts?.params?.scanCode ?? "").length > 64) return Promise.reject(new Error("400")); // as the API
  if (opts?.params?.scanCode) return Promise.resolve({ data: { data: near } });
  if (url === "/products") return Promise.resolve({ data: { data: [CRATE] } });
  return Promise.resolve({ data: [] });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, o?: GetOpts) => mockGet(url, o),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));
beforeEach(() => {
  bill = draft;
  near = [];
  answers = [];
  down = "";
  lag = null;
  mockGet.mockClear();
  mockPatch.mockReset().mockImplementation(() => Promise.resolve({ data: bill }));
});

const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));
const button = (name: RegExp) => screen.getByRole("button", { name });
const queryBox = () => screen.queryByPlaceholderText<HTMLInputElement>(/Scan barcode/);
const box = () => screen.getByPlaceholderText<HTMLInputElement>(/Scan barcode/);
async function edit(items: object[] = [COLA_LINE]) {
  bill = { ...draft, items };
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
}
function scan(code: string) {
  fireEvent.change(box(), { target: { value: box().value + code } });
  fireEvent.keyDown(box(), { key: "Enter" });
}
/** The next `n` lookups answer at the same moment (all of them when not said). */
async function answer(n = answers.length) {
  answers.splice(0, n).forEach((a) => a());
  await settle();
}
/** Qty, Pcs/case and cost of every line, as shown. */
const shown = () =>
  (screen.getAllByRole("spinbutton") as HTMLInputElement[]).map((b) => b.value).join(" ");
const field = (n: number, value: string) =>
  fireEvent.change(screen.getAllByRole("spinbutton")[n], { target: { value } });
const pressSave = () => fireEvent.click(button(/save changes/i));
const lines = (call = 0) =>
  mockPatch.mock.calls[call][1].items.map(
    (i: { id?: string; productId: string; qty: number; unitCost: number; packSize?: number }) =>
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

describe("counts what is scanned", () => {
  it("a case code five times in a burst is one line of 5", async () => {
    await edit();
    for (let n = 0; n < 5; n++) scan("CASE");
    expect(screen.getByText("Looking up…")).toBeVisible();
    await answer();
    expect(screen.queryByText("Looking up…")).toBeNull();
    expect(await saved()).toEqual([COLA_1, "new p-crate 5 x 12 pack 24"]);
  });

  it("a product already on the bill counts up on its own line", async () => {
    await edit();
    for (let n = 0; n < 3; n++) scan("COLA");
    await answer();
    expect(await saved()).toEqual(["i1 p1 4 x 40"]);
  });

  it("a cost typed between two scans stays", async () => {
    await edit();
    scan("CASE");
    await answer();
    field(5, "15");
    scan("CASE");
    await answer();
    expect(await saved()).toEqual([COLA_1, "new p-crate 2 x 15 pack 24"]);
  });

  it("a case code and a piece code are two lines", async () => {
    await edit();
    scan("CASE");
    scan("PIECE");
    await answer();
    expect(await saved()).toEqual([COLA_1, CRATE_1, "new p-crate 1 x 0.5"]);
  });

  it("a saved case line counts up at its own cost", async () => {
    await edit([
      {
        id: "i2",
        description: "Acme Crate",
        qty: 2,
        unitCost: 11.75,
        packSize: 24,
        productId: "p-crate",
      },
    ]);
    scan("CASE");
    await answer();
    expect(await saved()).toEqual(["i2 p-crate 3 x 11.75 pack 24"]);
  });

  it("a lot line is never counted", async () => {
    await edit([
      {
        id: "i3",
        description: "Acme Crate",
        qty: 2,
        unitCost: 10,
        packSize: 24,
        unitLabel: "24 Pieces",
        familyGroupId: "g1",
        productId: "p-crate",
      },
    ]);
    scan("CASE");
    await answer();
    expect(await saved()).toEqual(["i3 p-crate 2 x 10 pack 24", CRATE_1]);
  });

  it("an unknown code offers the near product and adds it only when told", async () => {
    near = [CRATE];
    await edit();
    scan("CRAT");
    await answer();
    expect(screen.getByText("Item not found: CRAT")).toBeInTheDocument();
    expect(screen.queryByText(/isn't saved yet/)).toBeNull();
    expect(shown()).toBe("1  40");
    const offer = screen.getByRole("group", { name: "Did you mean" });
    fireEvent.click(within(offer).getByRole("button", { name: "Add" }));
    expect(screen.queryByRole("group", { name: "Did you mean" })).toBeNull();
    expect(await saved()).toEqual([COLA_1, CRATE_1]);
  });

  it("Add on a near product empties the box, so the next scan is read whole", async () => {
    near = [COLA];
    await edit();
    scan("NO-SUCH");
    await answer();
    fireEvent.change(box(), { target: { value: "12" } });
    fireEvent.click(button(/^add$/i));
    scan("CASE");
    await answer();
    expect(await saved()).toEqual(["i1 p1 2 x 40", CRATE_1]);
  });

  it("what is typed or added while a lookup is out stays", async () => {
    await edit();
    scan("CASE");
    field(0, "7");
    fireEvent.click(button(/add item/i));
    await answer();
    expect(await saved()).toEqual(["i1 p1 7 x 40", CRATE_1]);
  });
});

it("answers in the wrong order: the lines are in the order of the scans, and it says what came last", async () => {
  await edit();
  scan("CASE");
  scan("COLA");
  answers.reverse();
  await answer(1);
  expect(shown()).toBe("1  40");
  await answer();
  expect(shown()).toBe("2  40 1 24 12.0000");
  expect(screen.getByText("Added Acme Cola")).toBeVisible();
});

it("a code that ends with Tab counts, and the cursor stays", async () => {
  await edit();
  fireEvent.change(box(), { target: { value: "CASE" } });
  expect(fireEvent.keyDown(box(), { key: "Tab" })).toBe(false);
  await answer();
  expect(await saved()).toEqual([COLA_1, CRATE_1]);
});

/** Every expected value here is what the field did before W-3302 (cab4455d88). */
it.each([
  ["the missing 3 of 01245", "01245", 3, "3", "012345"],
  ["the missing 5 at the end", "01234", 5, "5", "012345"],
  ["more words after a number", "Pallet 2", 8, " of 4", "Pallet 2 of 4"],
  ["more words after a word", "Freight", 7, " in", "Freight in"],
])(
  "a line's own field keeps the text typed on after Enter: %s",
  async (_n, text, at, more, whole) => {
    await edit();
    fireEvent.click(button(/add item/i));
    const input = screen.getByPlaceholderText<HTMLInputElement>(/^Search products/);
    const type = (keys: string) => {
      for (const key of keys) {
        const [from, to] = [input.selectionStart ?? 0, input.selectionEnd ?? 0];
        const { value } = input;
        fireEvent.change(input, {
          target: { value: value.slice(0, from) + key + value.slice(to) },
        });
        input.setSelectionRange(from + 1, from + 1);
      }
    };
    fireEvent.focus(input);
    type(text);
    fireEvent.keyDown(input, { key: "Enter" });
    await answer();
    input.setSelectionRange(at, at); // a click into the text
    type(more);
    expect(input).toHaveValue(whole);
  },
);

describe("Save with a lookup out", () => {
  it.each([1, 2])("%i out: waits for the last one, then sends once", async (n) => {
    await edit();
    for (let i = 0; i < n; i++) scan("CASE");
    pressSave();
    for (let i = 0; i < n; i++) {
      await settle();
      expect(mockPatch).not.toHaveBeenCalled();
      expect(button(/save changes/i)).toBeDisabled();
      expect(button(/^cancel$/i)).toBeEnabled();
      await answer(1);
    }
    await settle();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([COLA_1, `new p-crate ${n} x 12 pack 24`]);
    await waitFor(() => expect(queryBox()).toBeNull());
  });

  it("an unknown code keeps the edit open and says so; Save again sends without it", async () => {
    await edit();
    scan("NO-SUCH");
    pressSave();
    await answer();
    expect(screen.getByText("Item not found: NO-SUCH")).toBeInTheDocument();
    expect(
      screen.getByText("The bill isn't saved yet. Save again to save it without this item."),
    ).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
    expect(await saved()).toEqual([COLA_1]);
  });

  it("a lookup that never answers ends after 6 seconds; Save again sends without it", async () => {
    await edit();
    jest.useFakeTimers();
    try {
      scan("DEAD");
      pressSave();
      await act(() => jest.advanceTimersByTimeAsync(5_900));
      expect(button(/save changes/i)).toBeDisabled();
      await act(() => jest.advanceTimersByTimeAsync(200));
    } finally {
      jest.useRealTimers();
    }
    expect(screen.getByText("DEAD: Scan lookup failed — try again")).toBeInTheDocument();
    expect(screen.getByText(/The bill isn't saved yet/)).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
    expect(await saved()).toEqual([COLA_1]);
  });

  it("a second lookup for the same code does not make Save wait longer than 6 seconds", async () => {
    await edit();
    scan("CASE");
    scan("NO-SUCH");
    jest.useFakeTimers();
    try {
      answers.pop()!();
      pressSave();
      await act(() => jest.advanceTimersByTimeAsync(6_000));
    } finally {
      jest.useRealTimers();
    }
    expect(mockPatch).not.toHaveBeenCalled();
    expect(screen.getByText("CASE was not added in time.")).toBeInTheDocument();
    expect(screen.getAllByText(/The bill isn't saved yet/).length).toBeGreaterThan(0);
    await answer(); // too late: it was said to be left out
    expect(await saved()).toEqual([COLA_1]);
  });

  it("Cancel while Save waits sends nothing, and Edit again shows the saved lines", async () => {
    await edit();
    scan("CASE");
    pressSave();
    fireEvent.click(button(/^cancel$/i));
    await answer();
    expect(mockPatch).not.toHaveBeenCalled();
    fireEvent.click(button(/^edit$/i));
    expect(shown()).toBe("1  40");
    expect(button(/save changes/i)).toBeEnabled();
  });

  it("a code not found after Cancel is named, with nothing about a save", async () => {
    await edit();
    scan("NO-SUCH");
    pressSave();
    fireEvent.click(button(/^cancel$/i));
    await answer();
    expect(screen.getByText("Item not found: NO-SUCH")).toBeInTheDocument();
    expect(screen.queryByText(/isn't saved yet/)).toBeNull();
  });

  it("an answer to a cancelled edit is not on the next one", async () => {
    await edit();
    scan("CASE");
    fireEvent.click(button(/^cancel$/i));
    fireEvent.click(button(/^edit$/i));
    await answer();
    expect(shown()).toBe("1  40");
    expect(await saved()).toEqual([COLA_1]);
  });

  it("no scan is taken while the bill is being sent, and the box keeps the cursor", async () => {
    let refuse!: () => void;
    mockPatch.mockImplementationOnce(
      () => new Promise((_ok, no) => (refuse = () => no({ response: { status: 500 } }))),
    );
    await edit();
    box().focus();
    pressSave();
    await settle();
    expect(box()).toHaveAttribute("readonly");
    scan("CASE");
    expect(answers).toHaveLength(0);
    expect(box()).toHaveFocus();
    refuse();
    await waitFor(() => expect(box()).not.toHaveAttribute("readonly"));
  });

  it("the duplicate banner's button waits too, then saves anyway", async () => {
    mockPatch.mockImplementationOnce(() =>
      Promise.reject({
        response: {
          status: 409,
          data: {
            code: "DUPLICATE_VENDOR_BILL",
            duplicate: {
              billId: "b9",
              billNumber: "BILL-000009",
              totalOwed: 40,
              billDate: "2026-12-01",
              resumable: false,
            },
          },
        },
      }),
    );
    await edit();
    pressSave();
    const anyway = await screen.findByRole("button", { name: /anyway/i });
    scan("CASE");
    fireEvent.click(anyway);
    await settle();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    await answer();
    await settle();
    expect(mockPatch).toHaveBeenCalledTimes(2);
    expect(mockPatch.mock.calls[1][1]).toMatchObject({ allowDuplicate: true });
    expect(lines(1)).toEqual([COLA_1, CRATE_1]);
  });
});

it.each(["RECEIVED", "PARTIAL", "PAID", "VOID", "DRAFT"])(
  "a %s bill outside Edit has no scan box",
  async (status) => {
    bill = { ...draft, status };
    renderWithProviders(<VendorBillDetailPage />);
    await screen.findByRole("heading", { name: "BILL-000001" });
    expect(queryBox()).toBeNull();
  },
);

/** W-3592: keys at `gap` ms, with the time in the event as a browser gives it. Only a `wait` rests. */
let at = 0;
async function wait(ms: number) {
  at += ms;
  await act(() => jest.advanceTimersByTimeAsync(ms));
}
async function keys(text: string, gap = 10) {
  for (const key of text) {
    await wait(gap);
    put(box().value + key);
  }
}
/** The box's text after one key, one paste or one edit. */
function put(value: string) {
  const event = createEvent.change(box(), { target: { value } });
  Object.defineProperty(event, "timeStamp", { value: at });
  fireEvent(box(), event);
}
async function reply(n = answers.length) {
  answers.splice(0, n).forEach((a) => a());
  await wait(0);
}

describe("a scanner that sends no end key", () => {
  const [A, B, UNKNOWN] = ["733000000011", "733000000028", "999000111222"];
  beforeEach(async () => {
    await edit();
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());
  /** The press on Save changes, which leaves the box first. */
  function leaveAndSave() {
    fireEvent.blur(box());
    pressSave();
  }

  it("a code without an end key counts", async () => {
    await keys(A);
    await wait(300);
    await reply();
    expect(shown()).toBe("2  40");
    expect(box()).toHaveValue("");
  });

  it("two codes without an end key, a second apart", async () => {
    for (const code of [A, B]) {
      await keys(code);
      await wait(1_000);
      await reply();
    }
    expect(shown()).toBe("2  40 1 24 12.0000");
    expect(box()).toHaveValue("");
  });

  it("a code without an end key, then Save at once", async () => {
    await keys(B);
    leaveAndSave();
    expect(mockPatch).not.toHaveBeenCalled();
    await reply();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([COLA_1, CRATE_1]);
  });

  it("Save by a tap that stays in the box, right after a scan: saved with it", async () => {
    await keys(B);
    pressSave();
    expect(mockPatch).not.toHaveBeenCalled();
    await reply();
    expect(lines()).toEqual([COLA_1, CRATE_1]);
  });

  /** The one message about text that stayed in the box. */
  const left = (text: string) => screen.queryAllByText(`Left in the scan box, not added: ${text}`);

  it("a scan that ends just before the 6 seconds is named", async () => {
    await keys(B);
    pressSave(); // no blur
    await wait(5_900);
    put(box().value + UNKNOWN);
    await wait(200);
    expect(lines()).toEqual([COLA_1]);
    expect(left(B + UNKNOWN)).toHaveLength(1);
  });

  it("an unknown code without an end key does not take Save back", async () => {
    await keys(UNKNOWN);
    leaveAndSave();
    await reply();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([COLA_1]);
    expect(left(UNKNOWN)).toHaveLength(1);
    expect(screen.queryByText(/isn't saved yet/)).toBeNull();
  });

  it("no answer in 6 seconds: saved without it, and the code is named", async () => {
    await keys(B);
    leaveAndSave();
    await wait(6_000);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([COLA_1]);
    expect(left(B)).toHaveLength(1);
  });

  it("an unknown code with Enter beside it still takes Save back", async () => {
    scan("NO-SUCH");
    await keys(B);
    leaveAndSave();
    await reply();
    expect(mockPatch).not.toHaveBeenCalled();
    expect(shown()).toBe("1  40 1 24 12.0000");
  });

  const line = () => document.querySelector("p[aria-live=polite]")!.textContent;
  async function count(code: string) {
    await keys(code);
    await wait(300);
    await reply();
    await wait(1_000);
  }

  it("a failed lookup asks for Enter, which counts it once", async () => {
    down = A;
    await count(A);
    expect(line()).toBe(`${A}: scan lookup failed. Press Enter to try again.`);
    down = "";
    fireEvent.keyDown(box(), { key: "Enter" });
    await reply();
    expect(shown()).toBe("2  40");
  });

  it("a failed lookup, then the same item scanned again: 1, the failed one stays and is named", async () => {
    down = A;
    await count(A);
    down = "";
    await wait(1_000);
    await count(A);
    expect(shown()).toBe("2  40");
    expect(box()).toHaveValue(A);
    expect(line()).toBe(`Added Acme Cola. ${A}: scan lookup failed. Press Enter to try again.`);
  });

  it("a failed lookup is named also while a later scan is looked up", async () => {
    down = A;
    await keys(A);
    await wait(1_000);
    await keys(B);
    await wait(300);
    await reply(1);
    await wait(100);
    expect(screen.getAllByText(`Not on the bill: ${A}`).length).toBeGreaterThan(0);
  });

  it("two of three codes scanned at once stay: both are named", async () => {
    for (const code of ["999000111222", A, "888000111222"]) {
      await wait(200);
      await keys(code);
    }
    await wait(300);
    await reply();
    expect(
      screen.getAllByText("Not on the bill: 999000111222, 888000111222").length,
    ).toBeGreaterThan(0);
  });

  it("two unknown codes: no Enter for both together", async () => {
    await count(UNKNOWN);
    await count("888000111222");
    expect(line()).toBe(
      "888000111222 is not on the bill. Keep only this code in the box, then press Enter.",
    );
    expect(screen.getAllByText(`Not on the bill: ${UNKNOWN}, 888000111222`).length).toBeGreaterThan(
      0,
    );
  });

  it("a good code behind five unknown ones counts", async () => {
    for (const n of [1, 2, 3, 4, 5]) await count(UNKNOWN + n);
    await count(A);
    expect(shown()).toBe("2  40");
  });

  const named = () => screen.queryByText(/Not on the bill|not added/);

  it("two codes a second apart, then Save at once: both are saved, none is named", async () => {
    await keys(A);
    await wait(1_000);
    await keys(B);
    leaveAndSave();
    await reply();
    expect(lines()).toEqual(["i1 p1 2 x 40", CRATE_1]);
    expect(named()).toBeNull();
  });

  it("the same, and the first question never answers: only its code is named", async () => {
    await keys(A);
    await wait(1_000);
    await keys(B);
    leaveAndSave();
    answers.shift();
    await reply();
    await wait(6_000);
    expect(lines()).toEqual([COLA_1, CRATE_1]);
    expect(named()).toHaveTextContent(`Left in the scan box, not added: ${A}`);
  });

  /** Scans one a second, 10 ms a key or in one piece. */
  async function steady(codes: string[], piece = false) {
    for (const code of codes) {
      if (piece) put(box().value + code);
      else await keys(code);
      await wait(1_000 - (piece ? 0 : 10 * code.length));
    }
  }
  const lookups = () => mockGet.mock.calls.filter(([url]) => /\/products\/barcode\//.test(url));

  it.each([800, 2_000])("25 scans one a second, answers of %i ms: 25", async (ms) => {
    lag = () => ms;
    await steady(
      Array.from({ length: 25 }, (_, i) => (i % 2 ? B : A)),
      true,
    );
    await wait(3_000);
    expect(shown()).toBe("14  40 12 24 12.0000");
    expect(box()).toHaveValue("");
    expect(lookups()).toHaveLength(25);
  });

  it("the same product 10 times, answers of 2 s: 10", async () => {
    lag = () => 2_000;
    await steady(Array(10).fill(A));
    await wait(3_000);
    expect(shown()).toBe("11  40");
    expect(lookups()).toHaveLength(10);
  });

  it("answers in the wrong order: every scan counts, in the order of the scans", async () => {
    lag = (code) => (code === B ? 2_500 : 200);
    await steady([B, A, A]);
    await wait(3_000);
    expect(shown()).toBe("3  40 1 24 12.0000");
    expect(box()).toHaveValue("");
  });

  it("an unknown code in the middle stays alone and is named", async () => {
    lag = () => 1_500;
    await steady([A, "999000111222", B, A]);
    await wait(3_000);
    expect(shown()).toBe("3  40 1 24 12.0000");
    expect(box()).toHaveValue("999000111222");
    expect(line()).toMatch(/999000111222 is not on the bill\. Press Enter to look it up\.$/);
    expect(lookups()).toHaveLength(4);
  });

  it("an unknown code answered late does not name the good one behind it", async () => {
    lag = (code) => (code === B ? 200 : 1_500);
    await steady([UNKNOWN, B]);
    await wait(3_000);
    expect(shown()).toBe("1  40 1 24 12.0000");
    expect(box()).toHaveValue(UNKNOWN);
    expect(screen.getAllByText(`Not on the bill: ${UNKNOWN}`).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Not on the bill: .*733/)).toBeNull();
  });

  it("a scan that comes while an older answer is due is not cut", async () => {
    lag = () => 640; // the answer is there in the middle of the next scan
    await steady([A, B]);
    await wait(3_000);
    expect(shown()).toBe("2  40 1 24 12.0000");
    expect(box()).toHaveValue("");
  });

  it("a lookup that never answers holds the next scans 6 seconds, then they count", async () => {
    let first = true;
    lag = () => (first ? ((first = false), 1e9) : 300);
    await steady([A, B, B]);
    await wait(6_000);
    expect(shown()).toBe("1  40 2 24 12.0000");
    expect(box()).toHaveValue(A);
  });

  it("Save while the last of three is open: all three are saved", async () => {
    lag = () => 1_500;
    await steady([A, B, A]);
    leaveAndSave();
    expect(mockPatch).not.toHaveBeenCalled();
    await wait(2_000);
    expect(lines()).toEqual(["i1 p1 3 x 40", CRATE_1]);
    expect(named()).toBeNull();
  });

  async function replyAll() {
    for (let i = 0; i < 5; i++) await reply();
  }

  it("an answer just before Save, not drawn yet: saved with it", async () => {
    scan(B);
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    answers.splice(0).forEach((a) => a());
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(shown()).toBe("1  40");
    button(/save changes/i).click();
    env.IS_REACT_ACT_ENVIRONMENT = true;
    await wait(100);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([COLA_1, CRATE_1]);
  });

  it.each([
    ["a short code", "1042", () => keys("1042")],
    ["a short code typed slowly", "1042", () => keys("1042", 220)],
    ["letters only", "CASE", () => keys("CASE")],
    ["a long code typed slowly", B, () => keys(B, 220)],
    ["a code cut by hand", "1042", async () => (await keys("10423"), put("1042"))],
    ["a code of a product without a cost", "1099", () => keys("1099")],
    ["an unknown short code", "1055", () => keys("1055")],
    ["text with a space", "acme cola", () => keys("acme cola")],
  ])("%s left in the box: saved on the first press, without it, named", async (_n, text, type) => {
    await type();
    leaveAndSave();
    await wait(1_000);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([COLA_1]);
    expect(answers).toHaveLength(0);
    expect(queryBox()).toBeNull();
    expect(left(text)).toHaveLength(1); // still there after the edit
  });

  const cutCode = async () => {
    await keys(A.slice(0, 6));
    await wait(400);
    await keys(A.slice(6));
  };
  it.each([
    ["a code a longer one starts with", () => ((near = [{ sku: B + "1" }]), keys(B)), [], B],
    [
      "a short code, then a long one",
      async () => (await keys("1042"), await wait(200), await keys(B)),
      [CRATE_1],
      "1042",
    ],
    [
      "a long code, then a short one",
      async () => (await count(B), await keys("1042")),
      [CRATE_1],
      "1042",
    ],
    [
      "a code cut by a pause, its first part saved too",
      () => ((near = [{ sku: A }]), cutCode()),
      [],
      A,
    ],
    ["a code cut by a pause", () => ((down = "733000"), cutCode()), [], A],
    [
      "1042 around an unknown scan",
      async () => {
        await keys("10");
        await wait(1_000);
        await count(UNKNOWN);
        await keys("42");
      },
      [],
      `10${UNKNOWN}42`,
    ],
    [
      "an unknown code named a minute ago",
      async () => (await count(UNKNOWN), await wait(60_000)),
      [],
      UNKNOWN,
    ],
  ])("%s, then Save: named once, no wrong product", async (_n, type, more, text) => {
    await type();
    leaveAndSave();
    await replyAll();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([COLA_1, ...more]);
    expect(left(text)).toHaveLength(1);
    expect(screen.queryByText(/isn't saved yet/)).toBeNull();
  });

  it("a short code typed, its item picked in a line, then Save: once, the text is named", async () => {
    await keys("1042");
    fireEvent.click(button(/add item/i));
    fireEvent.focus(screen.getAllByPlaceholderText(/Search products/).at(-1)!);
    await wait(1_000);
    fireEvent.mouseDown(screen.getByRole("option", { name: /Acme Crate/ }));
    fireEvent.mouseUp(document.body); // a message waits while the mouse is down
    pressSave();
    await replyAll();
    expect(lines()).toEqual([COLA_1, CRATE_1]);
    expect(left("1042")).toHaveLength(1);
  });

  it("a scan without an answer, then a short code, then Save: one message with both", async () => {
    await keys(B);
    await wait(1_000);
    await keys("1042");
    pressSave();
    await wait(6_000);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(left(`${B}1042`)).toHaveLength(1);
  });
});
