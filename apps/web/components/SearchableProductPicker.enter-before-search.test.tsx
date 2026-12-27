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
  ["Escape was pressed", (i) => fireEvent.keyDown(i, { key: "Escape" })],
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

it("offline, the pick by name stays and the line says the code was not checked", async () => {
  byBarcode = () => Promise.reject(new Error("offline"));
  await quickTypist();
  expect(onChange.mock.calls.map((c) => c[0])).toEqual(["p-crate"]);
  expect(screen.getByRole("alert")).toHaveTextContent(/Couldn't look up that code/);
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

it("only the saved supplier bill and the scan review read the third value; the other users ignore it", () => {
  const readers = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((f) => {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) return readers(p);
      if (!/\.tsx$/.test(f.name) || /\.test\./.test(f.name)) return [];
      const src = fs.readFileSync(p, "utf8");
      const third = /<SearchableProductPicker[^>]*?onChange=\{\(\s*\w+,\s*\w+,\s*\w+/;
      return third.test(src) ? [p] : [];
    });
  const web = path.join(__dirname, "..");
  expect(
    ["app", "components"]
      .flatMap((d) => readers(path.join(web, d)))
      .map((p) => path.relative(web, p).replace(/\\/g, "/")),
  ).toEqual(["app/(dashboard)/vendor-bills/[id]/page.tsx", "components/ScanInvoiceModal.tsx"]);
});

it("the same text put back after closing the list: Enter picks the settled row", async () => {
  byBarcode = notFound;
  searchRows = [{ ...OTHER, sku: "XY-12345" }];
  const { input } = await setup();
  fireEvent.change(input, { target: { value: "XY-123" } });
  await screen.findByRole("option", { name: /XY-12345/ }, { timeout: 2000 });
  fireEvent.keyDown(input, { key: "Escape" });
  await scan(input, "XY-123");
  expect(onChange).toHaveBeenCalledWith("p-other", expect.objectContaining({ id: "p-other" }));
});

/** Bill lines keyed by position, each onChange closing over the rows of its own render (as the saved bill does). */
function Lines({ start }: { start: Array<{ id: string; label: string }> }) {
  const [rows, setRows] = React.useState(start);
  return (
    <>
      {rows.map((row, i) => (
        <div key={i}>
          <SearchableProductPicker
            async
            value={row.id}
            selectedLabel={row.label}
            onChange={(id, p) =>
              setRows(rows.map((r, n) => (n === i ? { id, label: p?.name ?? "" } : r)))
            }
          />
          <button onClick={() => setRows(rows.filter((_, n) => n !== i))}>remove {i}</button>
        </div>
      ))}
    </>
  );
}
const EMPTY = { id: "", label: "" };
const lines = () => screen.getAllByRole("textbox") as HTMLInputElement[];
const shown = () => lines().map((i) => i.value);
async function scanLine(n: number, code = CODE) {
  act(() => lines()[n].focus());
  await scan(lines()[n], code);
}
const tab = (n: number) => fireEvent.keyDown(lines()[n], { key: "Tab" });
const clickAway = () => fireEvent.mouseDown(document.body);

it.each([
  ["a saved line, then Tab", { id: "p-old", label: "Old Product" }, tab],
  ["an empty line, then Tab", EMPTY, tab],
  ["an empty line, then a click elsewhere", EMPTY, clickAway],
])("%s during a slow lookup still gets the product", async (_label, line, leave) => {
  const releases = held();
  renderWithProviders(<Lines start={[line]} />);
  await scanLine(0);
  await wait(100);
  act(() => void leave(0));
  act(() => lines()[0].blur());
  await act(async () => releases[0](SCANNED));
  expect(shown()).toEqual(["Cherry"]);
  expect(document.activeElement).toBe(document.body);
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
});

it.each([
  ["in order", [0, 1]],
  ["second first", [1, 0]],
])("two lines scanned quickly, answers %s: each in its own line", async (_label, order) => {
  const releases = held();
  renderWithProviders(<Lines start={[EMPTY, EMPTY]} />);
  await scanLine(0, "111");
  act(() => void tab(0));
  await scanLine(1, "222");
  for (const n of order)
    await act(async () => releases[n]({ ...SCANNED, id: `p-${n}`, name: `Item ${n}` }));
  expect(shown()).toEqual(["Item 0", "Item 1"]);
  expect(document.activeElement).toBe(lines()[1]);
});

it.each([
  ["this line is removed", 0],
  ["an earlier line is removed", 1],
])("when %s, no other line gets the product, and it says so", async (_label, scanned) => {
  const releases = held();
  renderWithProviders(<Lines start={[EMPTY, EMPTY, EMPTY]} />);
  await scanLine(scanned);
  act(() => void clickAway());
  fireEvent.click(screen.getByRole("button", { name: "remove 0" }));
  await act(async () => releases[0](SCANNED));
  expect(shown()).toEqual(["", ""]);
  expect(screen.getByRole("alert")).toHaveTextContent(`No product was picked for "${CODE}"`);
});

it.each([
  ["nothing is found", notFound, /No product was picked for "012345678905"/],
  ["the lookup fails", () => Promise.reject(new Error("offline")), /Couldn't look up that code/],
])("after Tab, when %s the line still says so", async (_label, answer, words) => {
  let release = () => {};
  byBarcode = () => new Promise((res, rej) => (release = () => void answer().then(res, rej)));
  renderWithProviders(<Lines start={[{ id: "p-old", label: "Old Product" }]} />);
  await scanLine(0);
  act(() => void tab(0));
  await act(async () => release());
  expect(await screen.findByRole("alert")).toHaveTextContent(words);
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
});

it("another product picked by hand in that line wins over the late answer", async () => {
  const releases = held();
  renderWithProviders(<Lines start={[EMPTY]} />);
  await scanLine(0);
  act(() => void tab(0));
  act(() => lines()[0].blur());
  act(() => lines()[0].focus());
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Apple/ }, { timeout: 2000 }));
  await act(async () => releases[0](SCANNED));
  expect(shown()).toEqual(["Acme Apple"]);
});

it("the edit cancelled meanwhile: nothing comes back, and the cursor stays where it is", async () => {
  const releases = held();
  const picked = jest.fn();
  function Edit() {
    const [editing, setEditing] = React.useState(true);
    return (
      <>
        {editing && <SearchableProductPicker async value="" onChange={picked} />}
        <button onClick={() => setEditing(false)}>cancel</button>
        <input aria-label="note" />
      </>
    );
  }
  renderWithProviders(<Edit />);
  await scanLine(0);
  act(() => screen.getByLabelText("note").focus());
  fireEvent.click(screen.getByRole("button", { name: "cancel" }));
  await act(async () => releases[0](SCANNED));
  expect(picked).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByLabelText("note"));
});

it("keyed lines: removing another line keeps the late answer for this one", async () => {
  const releases = held();
  const picked = jest.fn();
  function Keyed() {
    const [rows, setRows] = React.useState(["a", "b"]);
    return (
      <>
        {rows.map((k) => (
          <SearchableProductPicker
            key={k}
            async
            keyedRows
            value=""
            onChange={(...x) => picked(k, ...x)}
          />
        ))}
        <button onClick={() => setRows(["b"])}>remove a</button>
      </>
    );
  }
  renderWithProviders(<Keyed />);
  await scanLine(1);
  fireEvent.click(screen.getByRole("button", { name: "remove a" }));
  await act(async () => releases[0](SCANNED));
  expect(picked.mock.calls).toEqual([["b", "p-cola", SCANNED, true]]);
});

/** "100" takes the mints by name at once; the exact answer (the tape) is held. */
async function mintsPicked() {
  const releases = held();
  listRows = [{ ...OTHER, id: "p-mints", name: "Acme Mints 100s" }, OTHER];
  renderWithProviders(<Lines start={[EMPTY]} />);
  act(() => lines()[0].focus());
  await screen.findByRole("option", { name: /Mints/ });
  await scan(lines()[0], "100");
  expect(shown()).toEqual(["Acme Mints 100s"]);
  return () => act(async () => releases[0]({ ...SCANNED, id: "p-tape", name: "Tape" }));
}

it("the exact code then swaps the line", async () => {
  const answer = await mintsPicked();
  await answer();
  expect(shown()).toEqual(["Tape"]);
});

it.each([
  ["cleared", async () => void fireEvent.click(screen.getByTitle("Clear selection")), ""],
  [
    "replaced by hand",
    async () => {
      act(() => lines()[0].blur());
      act(() => lines()[0].focus());
      fireEvent.mouseDown(
        await screen.findByRole("option", { name: /Acme Apple/ }, { timeout: 2000 }),
      );
    },
    "Acme Apple",
  ],
])("a name pick that was %s is not swapped", async (_label, change, left) => {
  const answer = await mintsPicked();
  await change();
  await answer();
  expect(shown()).toEqual([left]);
});

it("nothing found after a name pick leaves it, with no note", async () => {
  byBarcode = notFound;
  await quickTypist();
  expect(onChange.mock.calls.map((c) => c[0])).toEqual(["p-crate"]);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("the open list is placed again when the line under the field appears", async () => {
  const rect = jest
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const bottom = this.querySelector('[role="alert"]') ? 160 : 130;
      return { top: 100, bottom, left: 0, right: 200, width: 200, height: bottom - 100 } as DOMRect;
    });
  byBarcode = () => Promise.reject(new Error("offline"));
  const { input } = await setup();
  await scan(input);
  await screen.findByRole("alert");
  const list = document.querySelector<HTMLElement>("[data-anchored-list]")!;
  expect(list.style.top).toBe("162px");
  rect.mockRestore();
});

it("a hand pick in the same render as the late answer stays", async () => {
  const answer = await mintsPicked();
  act(() => lines()[0].blur());
  act(() => lines()[0].focus());
  const apple = await screen.findByRole("option", { name: /Acme Apple/ }, { timeout: 2000 });
  await act(async () => {
    fireEvent.mouseDown(apple);
    await answer();
  });
  expect(shown()).toEqual(["Acme Apple"]);
});

it("the line's own code, in its name and scanned again, is a plain code pick", async () => {
  byBarcode = () => Promise.resolve({ data: { ...OTHER, name: "Acme Mints 100s" } });
  listRows = [{ ...OTHER, name: "Acme Mints 100s" }];
  renderWithProviders(
    <SearchableProductPicker
      async
      value={OTHER.id}
      selectedLabel="Acme Mints"
      onChange={onChange}
    />,
  );
  const input = screen.getByRole("textbox") as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Mints/ });
  await scan(input, "100");
  await waitFor(() => expect(onChange.mock.calls.map((c) => c[2])).toEqual([undefined, true]));
});
