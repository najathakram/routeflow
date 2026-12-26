import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { SearchableProductPicker } from "./SearchableProductPicker";

/**
 * W-3265: in async mode the search is debounced 300 ms, so a scanner's Enter arrived while the list still
 * answered the PREVIOUS text and picked its first row. `apiClient` is mocked at the module boundary.
 */
const OTHER = { id: "p-other", name: "Acme Apple", sku: "AA-1", isActive: true };
const SCANNED = {
  id: "p-cola",
  name: "Cherry",
  variantName: "Cherry",
  parentProductId: "fam",
  parent: { name: "Acme Cola" },
  isActive: true,
  unitsPerBox: 24,
  averageCost: "0.50",
};
const CODE = "012345678905";

/** Answers `GET /products/barcode/<code>`; a test swaps it. */
let byBarcode: () => Promise<unknown>;
let listRows: unknown[];
let scanRows: unknown[];
let searchRows: unknown[];
const notFound = () => Promise.reject({ response: { status: 404 } });
const mockGet = jest.fn((url: string, opts?: { params?: Record<string, unknown> }) => {
  if (url.startsWith("/products/barcode/")) return byBarcode();
  if (opts?.params?.scanCode) return Promise.resolve({ data: { data: scanRows } });
  return Promise.resolve({ data: { data: opts?.params?.search ? searchRows : listRows } });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (u: string, o?: { params?: Record<string, unknown> }) => mockGet(u, o) },
}));

const onChange = jest.fn();
beforeEach(() => {
  onChange.mockClear();
  mockGet.mockClear();
  byBarcode = () => Promise.resolve({ data: SCANNED });
  listRows = [OTHER];
  scanRows = [];
  searchRows = [];
});

async function setup(props: { excludeIds?: string[] } = {}) {
  const view = renderWithProviders(
    <SearchableProductPicker async value="" onChange={onChange} {...props} />,
  );
  const input = screen.getByRole("textbox") as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findAllByRole("option", { name: /Acme/ });
  return { input, ...view };
}
/** Scanner pace: the text and Enter land before the 300 ms debounce. */
async function scan(input: HTMLInputElement, code = CODE) {
  fireEvent.change(input, { target: { value: code } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
}
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
/** A barcode answer the test releases by hand. */
function held() {
  const releases: Array<(p: unknown) => void> = [];
  byBarcode = () => new Promise((r) => releases.push((p) => r({ data: p })));
  return releases;
}

it("scan + Enter picks the scanned product, not the first row of the old list", async () => {
  const { input } = await setup();
  await scan(input);
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true));
  expect(onChange).toHaveBeenCalledTimes(1);
});

it("the debounce has passed but that search is still loading: same rule", async () => {
  const { input } = await setup();
  mockGet.mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.change(input, { target: { value: CODE } });
  await wait(350);
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true));
});

it.each([
  ["an unknown code", () => {}],
  ["a name (one near hit is only a guess)", () => (scanRows = [OTHER])],
  ["a family", () => (byBarcode = () => Promise.resolve({ data: { ...SCANNED, kind: "FAMILY" } }))],
])("%s: nothing is picked, the list and text stay", async (_label, arrange) => {
  byBarcode = notFound;
  arrange();
  const { input } = await setup();
  await scan(input);
  await wait(20);
  expect(onChange).not.toHaveBeenCalled();
  expect(input.value).toBe(CODE);
  expect(input).toHaveAttribute("aria-controls");
});

it("an excluded product is not picked", async () => {
  const { input } = await setup({ excludeIds: ["p-cola"] });
  await scan(input);
  await wait(20);
  expect(onChange).not.toHaveBeenCalled();
});

it("a code stored only as SKU is picked", async () => {
  byBarcode = notFound;
  scanRows = [{ ...SCANNED, sku: CODE }];
  const { input } = await setup();
  await scan(input);
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", scanRows[0], true));
});

it("an archived product says so and is not picked", async () => {
  byBarcode = () => Promise.resolve({ data: { ...SCANNED, isActive: false } });
  const { input } = await setup();
  await scan(input);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Cherry is archived — reactivate it first",
  );
  expect(onChange).not.toHaveBeenCalled();
});

it("a failed lookup says so and keeps the text, selected for the next scan", async () => {
  byBarcode = () => Promise.reject(new Error("offline"));
  const { input } = await setup();
  await scan(input);
  expect(await screen.findByRole("alert")).toHaveTextContent(/Couldn't look up that code/);
  expect(input.value).toBe(CODE);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, CODE.length]);
  expect(onChange).not.toHaveBeenCalled();
});

it("two fast scans in one field: the last one wins", async () => {
  const releases = held();
  const { input } = await setup();
  await scan(input, "111");
  await scan(input, "222");
  await act(async () => releases[1]({ ...SCANNED, id: "p-2" }));
  await act(async () => releases[0]({ ...SCANNED, id: "p-1" }));
  expect(onChange.mock.calls.map((c) => c[0])).toEqual(["p-2"]);
});

it.each<[string, (input: HTMLInputElement, unmount: () => void) => void]>([
  ["the text changed", (i) => fireEvent.change(i, { target: { value: "x" } })],
  ["the list closed", (i) => fireEvent.keyDown(i, { key: "Tab" })],
  ["another product was picked", () => fireEvent.mouseDown(screen.getByRole("option"))],
  ["the field is gone", (_i, unmount) => unmount()],
])("a late answer is dropped when %s", async (_label, act_) => {
  const releases = held();
  const { input, unmount } = await setup();
  await scan(input);
  act_(input, unmount);
  onChange.mockClear();
  await act(async () => releases[0](SCANNED));
  expect(onChange).not.toHaveBeenCalled();
});

it("the answer goes to the caller's latest onChange, not the one from the Enter", async () => {
  const releases = held();
  const stale = jest.fn();
  const view = renderWithProviders(<SearchableProductPicker async value="" onChange={stale} />);
  const input = screen.getByRole("textbox") as HTMLInputElement;
  fireEvent.focus(input);
  await scan(input);
  view.rerender(<SearchableProductPicker async value="" onChange={onChange} />);
  await act(async () => releases[0](SCANNED));
  expect(stale).not.toHaveBeenCalled();
  expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true);
});

it("Enter on a settled list picks the highlighted row, with no lookup", async () => {
  const { input } = await setup();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onChange).toHaveBeenCalledWith("p-other", expect.objectContaining({ id: "p-other" }));
  expect(mockGet.mock.calls.some(([u]) => u.startsWith("/products/barcode/"))).toBe(false);
});

it("Enter after an arrow key on the rows shown picks that row, settled or not", async () => {
  listRows = [OTHER, { ...OTHER, id: "p-second", name: "Acme Banana" }];
  const { input } = await setup();
  fireEvent.change(input, { target: { value: "ban" } });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onChange).toHaveBeenCalledWith("p-second", expect.objectContaining({ id: "p-second" }));
});

it("an arrow key followed by more typing no longer counts", async () => {
  const { input } = await setup();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await scan(input);
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true));
});

it("static mode filters at once and never looks up", () => {
  renderWithProviders(<SearchableProductPicker value="" onChange={onChange} products={[OTHER]} />);
  const input = screen.getByRole("textbox") as HTMLInputElement;
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "Apple" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onChange).toHaveBeenCalledWith("p-other", OTHER);
  expect(mockGet).not.toHaveBeenCalled();
});

/** The same code again, over the selected text: a scanner types it key by key, so the field does change. */
async function rescan(input: HTMLInputElement) {
  fireEvent.change(input, { target: { value: CODE[0] } });
  await scan(input);
}
/** First scan, then long enough for the list of that very code to load: it holds a near hit by SKU. */
async function scanThenSettle() {
  searchRows = [{ ...OTHER, sku: `${CODE}-12` }];
  const view = await setup();
  await scan(view.input);
  await screen.findByRole("option", { name: /Acme Apple/ }, { timeout: 2000 });
  await wait(400);
  return view;
}

it.each([
  ["an unknown code", notFound],
  ["a family code", () => Promise.resolve({ data: { ...SCANNED, kind: "FAMILY" } })],
])("%s scanned twice picks nothing", async (_label, answer) => {
  byBarcode = answer;
  const { input } = await scanThenSettle();
  await rescan(input);
  await wait(20);
  expect(onChange).not.toHaveBeenCalled();
});

it("a slow lookup scanned twice picks the exact product", async () => {
  const releases = held();
  const { input } = await scanThenSettle();
  await rescan(input);
  await act(async () => releases[1](SCANNED));
  expect(onChange.mock.calls.map((c) => c[0])).toEqual(["p-cola"]);
});

it("a rescan after a failed lookup picks the exact product", async () => {
  byBarcode = () => Promise.reject(new Error("offline"));
  const { input } = await scanThenSettle();
  byBarcode = () => Promise.resolve({ data: SCANNED });
  await rescan(input);
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true));
  expect(onChange).toHaveBeenCalledTimes(1);
});

/** "col" has loaded its list; one more letter and Enter at once. */
async function quickTypist() {
  searchRows = [{ ...OTHER, id: "p-crate", name: "Acme Cola" }];
  const { input } = await setup();
  fireEvent.change(input, { target: { value: "col" } });
  await screen.findByRole("option", { name: /Acme Cola/ }, { timeout: 2000 });
  await scan(input, "cola");
  await wait(20);
}

it("a quick typist's Enter picks the row whose name holds the text, once no code matches", async () => {
  byBarcode = notFound;
  await quickTypist();
  expect(onChange.mock.calls.map((c) => c[0])).toEqual(["p-crate"]);
});

it("offline, a name is not enough: the text could be a code", async () => {
  byBarcode = () => Promise.reject(new Error("offline"));
  await quickTypist();
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent(/Couldn't look up that code/);
});

it("an exact code wins over a row whose name holds it", async () => {
  listRows = [{ ...OTHER, id: "p-mints", name: "Acme Mints 100s" }];
  byBarcode = notFound;
  scanRows = [{ ...SCANNED, id: "p-tape", name: "Acme Tape", sku: "100" }];
  const { input } = await setup();
  fireEvent.change(input, { target: { value: "100" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  expect(onChange.mock.calls.map((c) => c[0])).toEqual(["p-tape"]);
});

it("Enter after a failed lookup, with an empty list, looks up again", async () => {
  byBarcode = () => Promise.reject(new Error("offline"));
  const { input } = await setup();
  await scan(input);
  await screen.findByRole("alert");
  await wait(400);
  expect(screen.queryByRole("option")).not.toBeInTheDocument();
  byBarcode = () => Promise.resolve({ data: SCANNED });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true));
});

it("a scanned code that is part of another product's SKU is looked up, not taken", async () => {
  listRows = [{ ...OTHER, sku: `${CODE}-12`, barcode: CODE }];
  const { input } = await setup();
  await scan(input);
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true));
  expect(onChange).toHaveBeenCalledTimes(1);
});

it("a settled list: Enter on an exact code says so, and picks that product over the first row", async () => {
  const { input } = await setup();
  fireEvent.change(input, { target: { value: CODE } });
  await wait(350);
  await wait(50); // the search for that text is asked once the debounce has rendered
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("p-cola", SCANNED, true));
});

it("a settled list: digits that are no code pick the row shown, unmarked", async () => {
  byBarcode = notFound;
  searchRows = [OTHER];
  const { input } = await setup();
  fireEvent.change(input, { target: { value: "99999999" } });
  await wait(350);
  await wait(50); // the search for that text is asked once the debounce has rendered
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(onChange.mock.calls).toEqual([["p-other", expect.anything()]]));
});

it("a pick by name after a lookup that found nothing sends two values", async () => {
  byBarcode = notFound;
  const { input } = await setup();
  await scan(input, "Apple");
  await waitFor(() => expect(onChange.mock.calls).toEqual([["p-other", OTHER]]));
  expect(mockGet.mock.calls.some(([u]) => u.startsWith("/products/barcode/"))).toBe(true);
});

it("only the saved supplier bill reads the third value; the other users ignore it", () => {
  const readers = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((f) => {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) return readers(p);
      if (!/\.tsx$/.test(f.name) || /\.test\./.test(f.name)) return [];
      const src = fs.readFileSync(p, "utf8");
      return src.includes("<SearchableProductPicker") && /\bbyCode\b/.test(src) ? [p] : [];
    });
  const web = path.join(__dirname, "..");
  expect(
    ["app", "components"]
      .flatMap((d) => readers(path.join(web, d)))
      .map((p) => path.relative(web, p)),
  ).toEqual(["app/(dashboard)/vendor-bills/[id]/page.tsx"]);
});
