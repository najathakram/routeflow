import * as React from "react";
import { act, createEvent, fireEvent, render } from "@testing-library/react";
import { withScanned } from "./bill-scan";
import { useBillScans } from "./use-bill-scans";
import { useLineScans } from "./use-line-scans";

/**
 * W-3584: orders nobody thought of. Figures typed, scans, answers in any order, lines added, taken off and picked by
 * hand, all at random from a fixed seed. After each step every line is what `want` says, so no figure and no product is
 * gone, and each scan is counted once or named. jsdom has no "-" or "." in a number box; those ran in Chromium.
 */
const SEED = 3584;
const SEQUENCES = 25;

const PRODUCTS: Record<string, string> = {
  "733000000035": "Bag",
  "733000000011": "Cola",
  "00AB-00012345": "Bag",
  "1042": "Mug",
};
const CODES = [...Object.keys(PRODUCTS), "733000000011", "999000111222"];
const mockOut: Array<() => void> = [];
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
      mockOut.push(() =>
        answer(
          PRODUCTS[code]
            ? { product: product(PRODUCTS[code]), miss: "" }
            : { miss: `Item not found: ${code}` },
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
type Want = Row & { n: number; waits?: boolean };
let want: Want[];
let at: { n: number; box: Box; over: boolean; typed: boolean } | undefined;
let lines = 0;
const wanted = (row: Row): Want => ({ ...row, n: ++lines });
function answered(n: number, id: string) {
  const line = want.find((r) => r.n === n);
  const waits = line?.waits;
  if (line) line.waits = false;
  if (waits && line!.productId === id) return; // picked by hand meanwhile
  const only = isFree(want, true) ? want[0] : undefined;
  const empty = line && !line.productId ? line : only;
  if (empty) {
    if (at?.n === empty.n && at.box === "cost" && !empty.own) at.over = true;
    return void Object.assign(empty, fill(empty, { id }));
  }
  const typing = (r: Want) => at?.n === r.n && at.box === "qty" && at.typed;
  const same = want.find((r) => r.productId === id);
  if (!same || typing(same)) return void want.push(wanted({ ...fill(EMPTY, { id }), own: false }));
  same.qty = String(Number(same.qty) + 1);
  if (at?.n === same.n && at.box === "qty") at.over = true;
}

let setRows: React.Dispatch<React.SetStateAction<Row[]>>;
let scanned: Array<{ code: string; counted: number }>;
function Form({ start }: { start: Row[] }) {
  const [rows, set] = React.useState(start);
  setRows = set;
  const scans = useBillScans(false);
  const place: typeof scans.place = (code, find, add, quiet, action) => {
    const scan = { code, counted: 0 };
    const n = at!.n;
    scanned.push(scan);
    const count = (p: Parameters<typeof add>[0]) => {
      scan.counted++;
      answered(n, (p as { id: string }).id);
      return add(p);
    };
    return scans.place(code, find, count, quiet, action);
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
  [want, at, scanned, marked] = [start.map(wanted), undefined, [], undefined];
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
      log.push(`(answer ${answer})`);
      mockOut.splice(answer, 1)[0]();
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

  for (let step = from(5, 12); step > 0; step--) {
    const what = next();
    const line = from(0, want.length - 1);
    if (!at || what < 0.2) {
      if (at) leave();
      at = { n: want[line].n, box: pick(["name", "qty", "qty", "cost"]), over: true, typed: false };
      log.push(`[${line} ${at.box}]`);
      act(() => box(line, at!.box).focus());
      marked = document.activeElement;
    } else if (what < 0.6) {
      const code = pick(CODES);
      const end = code === "1042" ? "Enter" : pick(["Enter", "Tab", ""]);
      log.push(`<${code} ${end}>`);
      const row = want.find((r) => r.n === at!.n)!;
      await pause(from(320, 900));
      for (const key of code) {
        await pause(from(5, 45));
        press(key);
      }
      if (end) press(end);
      else await wait(300);
      if (!row.productId) row.waits = true;
      Object.assign(at, { over: true, typed: false });
    } else if (what < 0.8 && at.box !== "name" && !at.typed) {
      const figure = String(from(2, 9999));
      log.push(figure);
      for (const digit of figure) {
        await pause(from(110, 400));
        const row = want.find((r) => r.n === at!.n)!;
        const name = at.box === "qty" ? "qty" : "unitCost";
        row[name] = (at.over ? "" : row[name]) + digit;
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
      want.splice(line, 1);
    } else {
      leave();
      const id = pick(["Bag", "Cola"]);
      log.push(`[pick ${line} ${id}]`);
      act(() => setRows((all) => all.map((r, i) => (i === line ? fill(r, { id }) : r))));
      Object.assign(want[line], fill(want[line], { id }));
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
      .toEqual([log.join(" "), code, PRODUCTS[code] ? 1 : true]);
  unmount();
  return scanned.length;
}

it(`seed ${SEED}, ${SEQUENCES} random sequences: nothing typed is lost, each scan counts once`, async () => {
  let scans = 0;
  for (let n = 0; n < SEQUENCES; n++) scans += await sequence(n);
  expect(scans).toBeGreaterThan(SEQUENCES);
}, 60_000);
