import * as React from "react";
import { act, createEvent, fireEvent, render } from "@testing-library/react";
import { withScanned } from "./bill-scan";
import { useBillScans } from "./use-bill-scans";
import { useLineScans } from "./use-line-scans";

/**
 * W-3584: orders nobody thought of. Figures typed, scans, answers in any order, lines added, taken off and picked by
 * hand or made new, codes not found, lookups that fail, all at random from a fixed seed. After each step every line is
 * what `want` says; only a scan that stops after its first digits may change its figure, with a notice. At the end `pieces` compares each product on the bill with what the person did: one piece a scan.
 * Both know the person's acts only, no rule of the hook. jsdom has no "-" or "." in a number box; those ran in Chromium.
 */
const SEED = 3584;
const SEQUENCES = 25;

const NEW = "999000111222"; // not known until "Create product"
const UPC = "733000000014"; // a real barcode, also sent with zeros before it
const REST = "006381333931"; // of the real barcode 4006381333931, no code by itself
const PRODUCTS: Record<string, string> = {
  [`4${REST}`]: "Bag",
  [UPC]: "Bag",
  [`0${UPC}`]: "Bag",
  [`00${UPC}`]: "Bag",
  "33000000014": "Mug", // own codes without a right check digit; a digit before one can make a real barcode
  "1234567": "Mug",
  "4006381333932": "Mug",
  "733000000035": "Bag",
  "733000000011": "Cola",
  "00AB-00012345": "Bag",
  "1042": "Mug",
};
const CODES = [...Object.keys(PRODUCTS), "733000000011", NEW, NEW];
const mockOut: Array<(down?: boolean) => void> = [];
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
const product = (id: string) => ({ id, name: id, unit: "piece", unitsPerBox: 1, averageCost: "2" });
jest.mock("./bill-scan", () => ({
  ...jest.requireActual("./bill-scan"),
  resolveBillScan: (code: string) =>
    new Promise((answer) =>
      mockOut.push((down) =>
        answer(
          PRODUCTS[code] && !down
            ? { product: product(PRODUCTS[code]), miss: "" }
            : {
                miss: `${down ? "Lookup failed" : "Item not found"}: ${code}`,
                ...(!down && { matches: [] }),
              },
        ),
      ),
    ),
}));

type Row = { productId: string; description: string; qty: string; unitCost: string; own?: boolean };
const EMPTY: Row = { productId: "", description: "", qty: "1", unitCost: "" };
const COLA: Row = { productId: "Cola", description: "Cola", qty: "3", unitCost: "9", own: true };
const STARTS = [[COLA], [EMPTY], [COLA, EMPTY], [{ ...EMPTY, unitCost: "4", own: true }]];
const fill = (row: Row, { id }: { id: string }) => ({
  ...row,
  productId: id,
  description: id,
  ...(row.own ? {} : { unitCost: "2" }),
});
/** The only line, and empty, as on New bill: the next product takes its place. */
const isFree = ([one, more]: Row[], inLine?: boolean) =>
  !more && !one.productId && !one.description && !(inLine && (one.unitCost || one.qty !== "1"));
type Box = "name" | "qty" | "cost";

/** What a person expects to see. `at`: the field they are in; `over`: its figure is highlighted. */
type Want = Row & { n: number };
let want: Want[];
let at: { n: number; box: Box; over: boolean; typed: boolean } | undefined;
let lines = 0;
/** The scans a person made. `blank`: its line had no product yet; `hand`: then picked there while this scan was out. */
type Scanned = {
  code: string;
  n: number;
  blank: boolean;
  hand?: string;
  ended?: boolean;
  counted: number;
};
let scanned: Scanned[];
/** What a person counts of each product: a scan is one piece, a figure typed or a line taken off counts as it shows. */
let pieces: Record<string, number>;
const piece = (id: string, n: number) => id && (pieces[id] = (pieces[id] ?? 0) + n);
const wanted = (row: Row): Want => ({ ...row, n: ++lines });
function answered(scan: Scanned, id: string) {
  const line = want.find((r) => r.n === scan.n);
  const others = scanned.filter((s) => s.n === scan.n && !s.ended);
  if (scan.hand === id && line?.productId === id)
    return others.forEach((s) => (s.hand = undefined)); // one pick is one piece
  piece(id, 1);
  const only = isFree(want, true) ? want[0] : undefined;
  const empty = line && !line.productId ? line : only;
  if (empty) {
    if (at?.n === empty.n && at.box === "cost" && !empty.own) at.over = true;
    piece(id, Number(empty.qty) - 1); // a count typed on the empty line
    others.forEach((s) => (s.blank = false));
    return void Object.assign(empty, fill(empty, { id }));
  }
  const typing = (r: Want) => at?.n === r.n && at.box === "qty" && at.typed;
  const same = want.find((r) => r.productId === id);
  if (!same || typing(same)) return void want.push(wanted({ ...fill(EMPTY, { id }), own: false }));
  same.qty = String(Number(same.qty) + 1);
  if (at?.n === same.n && at.box === "qty") at.over = true;
}

let setRows: React.Dispatch<React.SetStateAction<Row[]>>;
function Form({ start }: { start: Row[] }) {
  const [rows, set] = React.useState(start);
  setRows = set;
  const scans = useBillScans(false);
  const place: typeof scans.place = (code, find, add, quiet, action) => {
    const scan = scanned.find((s) => !s.code)!;
    scan.code = code;
    const count = (p: Parameters<typeof add>[0]) => {
      scan.counted++;
      scan.ended = true;
      answered(scan, (p as { id: string }).id);
      return add(p);
    };
    return scans.place(code, find, count, quiet, action).finally(() => (scan.ended = true)); // also not found
  };
  const add = (all: Row[], p: { id: string }, inLine?: boolean) =>
    withScanned<Row>(isFree(all, inLine) ? [] : all, p as ReturnType<typeof product>, (fresh) => ({
      ...EMPTY,
      ...fresh,
      unitCost: "2",
    }));
  const field = useLineScans({ ...scans, place }, rows, set, add, fill);
  const change = (i: number, patch: Partial<Row>) =>
    set((all) => all.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <div {...field.props}>
      {rows.map((r, i) => (
        <div key={i} data-line={i}>
          <input
            value={r.description}
            onChange={(e) => change(i, { description: e.target.value })}
          />
          <input type="number" value={r.qty} onChange={(e) => change(i, { qty: e.target.value })} />
          <input
            type="number"
            value={r.unitCost}
            onChange={(e) => change(i, { unitCost: e.target.value, own: true })}
          />
        </div>
      ))}
    </div>
  );
}

function random(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let clock = 1_000_000;
let marked: unknown; // the highlighted box: the next key goes over it
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(HTMLInputElement.prototype, "select").mockImplementation(function (this: unknown) {
    marked = this;
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});
async function wait(ms: number) {
  clock += ms;
  await act(() => jest.advanceTimersByTimeAsync(ms));
}
const fire = (el: Element, event: Event) =>
  fireEvent(el, Object.defineProperty(event, "timeStamp", { value: clock }));
function press(key: string) {
  const el = document.activeElement as HTMLInputElement;
  if (!fire(el, createEvent.keyDown(el, { key })) || key.length > 1) return;
  if (el.type === "number" && !/\d/.test(key)) return;
  const value = (marked === el ? "" : el.value) + key;
  marked = undefined;
  fire(el, createEvent.input(el, { target: { value }, data: key, inputType: "insertText" }));
}

async function sequence(n: number) {
  const next = random(SEED * 1000 + n);
  const from = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T,>(all: readonly T[]) => all[from(0, all.length - 1)];
  const start = pick(STARTS);
  const log: string[] = [start.map((r) => `${r.productId || "empty"} ${r.unitCost}`).join(", ")];
  [want, at, scanned, marked] = [start.map(wanted), undefined as typeof at, [], undefined];
  pieces = {};
  start.forEach((r) => piece(r.productId, Number(r.qty)));
  delete PRODUCTS[NEW];
  mockOut.length = 0;
  mockToast.mockClear();
  const { container, unmount } = render(<Form start={start.map((r) => ({ ...r }))} />);
  const box = (line: number, name: Box) =>
    container.querySelectorAll(`[data-line="${line}"] input`)[
      ["name", "qty", "cost"].indexOf(name)
    ] as HTMLInputElement;
  /** Time goes by, and now and then an answer comes, not always the oldest one's. */
  const pause = async (ms: number) => {
    if (next() < 0.15 && mockOut.length) {
      const answer = from(0, mockOut.length - 1);
      const down = next() < 0.15;
      log.push(`(answer ${answer}${down ? " fails" : ""})`);
      mockOut.splice(answer, 1)[0](down);
    }
    await wait(ms);
  };
  const leave = () => {
    act(() => (document.activeElement as HTMLElement).blur());
    at = undefined;
  };
  const check = () => {
    const shown = want.map((_, i) =>
      (["name", "qty", "cost"] as const).map((b) => box(i, b)?.value).join(" | "),
    );
    expect({ log: log.join(" "), shown, lines: container.querySelectorAll("[data-line]").length }) //
      .toEqual({
        log: log.join(" "),
        shown: want.map((r) => [r.description, r.qty, r.unitCost].join(" | ")),
        lines: want.length,
      });
  };

  const go = (line: number, name: Box) => {
    if (at) leave();
    at = { n: want[line].n, box: name, over: true, typed: false };
    log.push(`[${line} ${name}]`);
    act(() => box(line, name).focus());
    marked = document.activeElement;
  };
  const scan = async (code: string) => {
    const end = code === "1042" ? "Enter" : pick(["Enter", "Tab", ""]);
    log.push(`<${code} ${end}>`);
    const row = want.find((r) => r.n === at!.n)!;
    await pause(from(320, 900));
    scanned.push({ code: "", n: row.n, blank: !row.productId, counted: 0 });
    for (const key of code) {
      await pause(from(5, 45));
      press(key);
    }
    if (end) press(end);
    else await wait(300);
    Object.assign(at!, { over: true, typed: false });
  };

  /** A digit over the figure, then at once a code that is on file by itself: the digit is the figure. */
  const digit = async () => {
    const [one, code] = [
      String(from(1, 9)),
      pick(CODES.filter((c) => /^\d{7,}$/.test(c) && c !== NEW)),
    ];
    const row = want.find((r) => r.n === at!.n)!;
    const name = at!.box === "qty" ? "qty" : "unitCost";
    log.push(`${one}<${code}>`);
    await wait(from(1_100, 1_500));
    act(() => (document.activeElement as HTMLInputElement).select());
    press(one);
    if (name === "qty") piece(row.productId, Number(one) - Number(row.qty));
    else row.own = true;
    row[name] = one;
    await wait(from(110, 290));
    scanned.push({ code: "", n: row.n, blank: !row.productId, counted: 0 });
    for (const key of code) (press(key), await wait(5));
    press("Enter");
    Object.assign(at!, { over: true, typed: false });
  };

  /** The scanner stops after the zeros or the 4: the figure is as it was, or a notice names it. */
  const cut = async () => {
    const [start, stop] = [pick(["0", "00", "4"]), from(100, 900)];
    const rest = start === "4" ? REST : UPC;
    const row = want.find((r) => r.n === at!.n)!;
    const name = at!.box === "qty" ? "qty" : "unitCost";
    const el = document.activeElement as HTMLInputElement;
    log.push(`<${start} ${stop} ms ${rest}>`);
    await wait(from(320, 900));
    scanned.push({ code: "", n: row.n, blank: !row.productId, counted: 0 });
    const before = mockToast.mock.calls.length;
    for (const key of start) (await wait(5), press(key));
    await wait(stop - 5);
    for (const key of rest) (await wait(5), press(key));
    press("Enter");
    // The lookup decides about the 4; earlier scans answer and count before it.
    while (start === "4" && mockOut.length) (mockOut.shift()!(), await wait(100));
    const named = mockToast.mock.calls
      .slice(before)
      .some(([{ title }]) => /^Check line/.test(title));
    expect([log.join(" "), named || el.value]).toEqual([log.join(" "), named || row[name]]);
    if (name === "qty") piece(row.productId, Number(el.value) - Number(row.qty));
    else if (el.value !== row.unitCost) row.own = true;
    row[name] = el.value;
    Object.assign(at!, { over: true, typed: false });
  };

  for (let step = from(5, 12); step > 0; step--) {
    const what = next();
    const line = from(0, want.length - 1);
    if (!at || what < 0.2) {
      go(line, pick(["name", "qty", "qty", "cost"]));
    } else if (what < 0.35 && at.box !== "name") {
      await (what < 0.27 ? cut() : digit());
    } else if (what < 0.6) {
      await scan(pick(CODES));
    } else if (what < 0.8 && at.box !== "name" && !at.typed) {
      const figure = String(from(2, 9999));
      log.push(figure);
      for (const digit of figure) {
        await pause(from(110, 400));
        const row = want.find((r) => r.n === at!.n)!;
        const name = at.box === "qty" ? "qty" : "unitCost";
        const old = row[name];
        row[name] = (at.over ? "" : old) + digit;
        if (name === "qty") piece(row.productId, Number(row.qty) - Number(old));
        Object.assign(at, { over: false, typed: true });
        if (name === "unitCost") row.own = true;
        press(digit);
      }
    } else if (what < 0.88) {
      leave();
      log.push("[add]");
      act(() => setRows((all) => [...all, { ...EMPTY }]));
      want.push(wanted(EMPTY));
    } else if (what < 0.94 && want.length > 1) {
      leave();
      log.push(`[remove ${line}]`);
      act(() => setRows((all) => all.filter((_, i) => i !== line)));
      piece(want[line].productId, -Number(want[line].qty));
      want.splice(line, 1);
    } else {
      leave();
      const id = pick(["Bag", "Cola", "New"]);
      log.push(`[${id === "New" ? "create" : "pick"} ${line} ${id}]`);
      if (id === "New") PRODUCTS[NEW] = id;
      piece(want[line].productId, -Number(want[line].qty));
      piece(id, Number(want[line].qty));
      for (const s of scanned) if (s.n === want[line].n && s.blank && !s.ended) s.hand = id;
      act(() => setRows((all) => all.map((r, i) => (i === line ? fill(r, { id }) : r))));
      Object.assign(want[line], fill(want[line], { id }));
      check();
      go(line, pick(["name", "qty", "cost"])); // and now its own code
      await scan(Object.keys(PRODUCTS).findLast((code) => PRODUCTS[code] === id)!);
    }
    check();
  }
  if (at) leave();
  while (mockOut.length) (mockOut.shift()!(), await wait(0));
  await wait(7_000);
  check();
  const named = mockToast.mock.calls.map(([{ title }]) => title).join();
  for (const { code, counted } of scanned)
    expect([log.join(" "), code, counted || named.includes(code)]) //
      .toEqual([log.join(" "), code, counted ? 1 : true]);
  const bill: typeof pieces = {};
  for (const [i, { productId }] of want.entries())
    if (productId) bill[productId] = (bill[productId] ?? 0) + Number(box(i, "qty").value);
  const some = (all: typeof pieces) =>
    Object.entries(all)
      .filter(([, qty]) => qty)
      .sort();
  expect([log.join(" "), some(bill)]).toEqual([log.join(" "), some(pieces)]);
  unmount();
  return scanned.length;
}

it(`seed ${SEED}, ${SEQUENCES} random sequences: nothing typed is lost, each scan counts once`, async () => {
  let scans = 0;
  for (let n = 0; n < SEQUENCES; n++) scans += await sequence(n);
  expect(scans).toBeGreaterThan(SEQUENCES);
}, 60_000);
