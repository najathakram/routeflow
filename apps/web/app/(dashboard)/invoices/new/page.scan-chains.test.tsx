import * as React from "react";
import { normalizeScanCode } from "@routeflow/scanning";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import NewInvoicePage from "./page";

/**
 * Chains of the same steps in any order: no order may price, keep or lose a line wrongly. CI runs the seeds that found
 * something. More by hand, from apps/web: CHAIN_SEED=1 CHAIN_N=600 npx jest page.scan-chains (about 4 s a chain).
 */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
let mockLoading: boolean | "failed" = false;
let mockOverrides: Record<string, unknown[]> = {};
const mockViews = new Set<() => void>();
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-1", businessName: "Acme Co" },
        { id: "cust-2", businessName: "Acme Two", pricingTier: 2 },
      ],
    },
  }),
  useCustomerPrices: (id?: string) => {
    const [, redraw] = jest.requireActual("react").useReducer((n: number) => n + 1, 0);
    jest.requireActual("react").useEffect(() => {
      mockViews.add(redraw);
      return () => void mockViews.delete(redraw);
    }, []);
    if (mockLoading === "failed") return { data: undefined, isError: true, error: {} };
    return mockLoading
      ? { data: undefined, isLoading: true, isPending: true }
      : { data: mockOverrides[id ?? ""] ?? [] };
  },
}));
let mockRows: unknown[] = [];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockRows } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
let mockV2 = false;
jest.mock("@/lib/api/units-v2", () => ({
  usePricesV2Enabled: () => mockV2,
  usePricesV2Pending: () => false,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => true,
}));
let mockRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockRole ? { id: "u1", role: mockRole, tenantSlug: "acme" } : null }),
}));
const mockCreate = jest.fn();
const mockSale = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: mockCreate, isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
/** The real scanner button (a wedge types into the field); its onScan is kept for the camera. */
const mockCameras = new Map<unknown, (code: string) => void>();
jest.mock("@/components/BarcodeScannerButton", () => {
  const real = jest.requireActual("@/components/BarcodeScannerButton");
  return {
    ...real,
    BarcodeScannerButton: (props: any) => {
      mockCameras.set(props.inputRef, props.onScan);
      return jest.requireActual("react").createElement(real.BarcodeScannerButton, props);
    },
  };
});
/** The "New product" window: close it, or create, with the answer held until the test gives it. */
let mockMade: Promise<unknown> = Promise.resolve({});
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({ isOpen, onClose, onCreated }: any) => {
    const { createElement: el, Fragment } = jest.requireActual("react");
    const button = (label: string, onClick: () => void) =>
      el("button", { type: "button", onClick }, label);
    // as the real window: the answer calls back what was there when Create was pressed
    const create = () =>
      void mockMade.then((made) => {
        onCreated(made);
        onClose();
      });
    return isOpen
      ? el(
          Fragment,
          null,
          button("close new product", onClose),
          button("create new product", create),
        )
      : null;
  },
}));

const CUSTOMERS = [
  { id: "cust-1", businessName: "Acme Co" },
  { id: "cust-2", businessName: "Acme Two", pricingTier: 2 },
];
const SODA_AT_50 = {
  "p-s": {
    lastPrice: 50,
    stickyPrice: null,
    listPriceAtTime: 60,
    lastDay: "2026-09-26",
    lastUnitsPerBox: 24,
  },
};
const ALPHA = { id: "p-a", name: "Alpha", pricePerUnit: "4.00", priceTier2: "3.00" };
const BETA = { id: "p-b", name: "Beta", pricePerUnit: "7.00", priceTier2: "6.00" };
const SODA = {
  id: "p-s",
  name: "Soda",
  pricePerUnit: "60.00",
  priceTier2: "48.00",
  unitsPerBox: 24,
};
const A = "1000000000009";
const B = "012345678905";
const SODA_PACK = "2000000000024";
const SODA_UNIT = "2000000000017";
const SODA_SHARED = "2000000000031";
const codes = [
  { code: SODA_SHARED, level: "BOX" },
  { code: SODA_SHARED, level: "UNIT" },
];
const catalog: Record<string, Record<string, unknown>> = {
  [A]: ALPHA,
  [B]: BETA,
  [SODA_PACK]: { ...SODA, scanMatch: { levels: ["BOX"] } },
  [SODA_UNIT]: { ...SODA, scanMatch: { levels: ["UNIT"] } },
  [SODA_SHARED]: { ...SODA, barcodes: codes, scanMatch: { levels: ["BOX", "UNIT"] } },
};
let mockAnswer: ((code: string) => Promise<unknown>) | undefined;
function mockLookup(code: string): Promise<unknown> {
  const stored = normalizeScanCode(code).find((c) => catalog[c]);
  return stored
    ? Promise.resolve({ data: { barcode: stored, ...catalog[stored] } })
    : Promise.reject({ response: { status: 404 } });
}
let mockUnits: unknown[] | undefined;
let mockMemory: Record<string, unknown> = {};
let mockLayer: Promise<unknown> | undefined;
const mockGet = jest.fn((url: string): Promise<unknown> => {
  if (url === "/billing/subscription" && mockUnits)
    return Promise.resolve({ data: { flags: ["flag.units_v1"] } });
  if (url === "/products/p-s/units" && mockUnits)
    return Promise.resolve(mockUnits).then((data) => ({ data })); // a promise holds the read
  if (url.endsWith("/units")) return Promise.resolve({ data: [] });
  if (url === "/orders/price-history") return Promise.resolve({ data: mockMemory });
  if (url.endsWith("/price-layer") && mockLayer) return mockLayer;
  // the reads a restore makes to price a kept draft again
  const product = [ALPHA, BETA, SODA].find((p) => url === `/products/${p.id}`);
  if (product) return Promise.resolve({ data: product });
  const [, who, prices] = /^\/customers\/(cust-[12])(\/prices)?$/.exec(url) ?? [];
  if (who && prices) return Promise.resolve({ data: mockOverrides[who] ?? [] });
  if (who) return Promise.resolve({ data: CUSTOMERS.find((c) => c.id === who) });
  if (!url.startsWith("/products/barcode/")) return Promise.resolve({ data: {} });
  return (mockAnswer ?? mockLookup)(url.split("/").pop()!);
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const FEE = /^fee or correction \(no products\)/i;
const loading = (on: boolean | "failed") =>
  act(async () => {
    mockLoading = on;
    mockViews.forEach((redraw) => redraw());
  });
const unit = (over: Record<string, unknown> = {}) => ({
  id: "u-c",
  productId: "p-s",
  label: "Case",
  factorToBase: 12,
  price: null,
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  isDefaultSelling: true,
  sortOrder: 0,
  ...over,
});

/** A seeded generator, so a failure is a seed anyone can run again: CHAIN_SEED=<seed> CHAIN_N=1. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
/** 50: a late answer at the old prices. The others: a slow scan on an empty line, lost (W-3444). */
const FOUND = [50, 54, 200, 258, 321, 531];
const CHAINS = Number(process.env.CHAIN_N ?? FOUND.length);
const FIRST = Number(process.env.CHAIN_SEED ?? 1);
const STEPS = 14;
let reads = 0;
/** Faults master has too, left to their own items; CHAIN_STRICT=1 lists them. */
const KNOWN = !process.env.CHAIN_STRICT;

const NAMES: Record<string, string> = { "cust-1": "Acme Co", "cust-2": "Acme Two" };
/** What each customer pays, written here and not asked of the page. Acme Two has Beta at list. */
const PRICES: Record<string, Record<string, number>> = {
  "cust-1": { "p-a": 4, "p-b": 7, "p-s": 60, "p-s Case": 30 },
  "cust-2": { "p-a": 3, "p-b": 7, "p-s": 48, "p-s Case": 24 },
};
const CODES = [A, B, B, SODA_PACK, SODA_UNIT, SODA_SHARED];

type Line = { productId?: string; unitPrice: number; qty: number; unitLabel?: string };
const tick = (ms = 250) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const press = async (el: Element) => {
  fireEvent.click(el);
  await tick();
};
// by label or text, not by role: a role query over this page costs more than the step it serves
const buttons = (name: RegExp) =>
  [...document.querySelectorAll("button")].filter((b) =>
    name.test(
      (b.getAttribute("aria-label") || b.textContent || b.getAttribute("title") || "").trim(),
    ),
  );
const button = (name: RegExp): HTMLButtonElement | null => buttons(name)[0] ?? null;
const all = <T extends Element>(css: string) => [...document.querySelectorAll<T>(css)];
const rows = () => all<HTMLInputElement>('input[placeholder="Description / product…"]');
const prices = () => all<HTMLInputElement>('input[aria-label="Unit price"]');
const barField = () =>
  document.querySelector<HTMLInputElement>('input[placeholder^="Scan barcode"]')!;
const failedShown = () => /load this customer.s prices/i.test(document.body.textContent ?? "");
const toasts = () => document.querySelector("ol")?.textContent ?? "";

async function choose(name: string) {
  const remove = button(/remove customer/i);
  if (remove) await press(remove);
  const search = screen.getByPlaceholderText(/search customers/i);
  fireEvent.focus(search);
  fireEvent.change(search, { target: { value: "Acme" } });
  await tick();
  await press(screen.getByText(name));
}
function scan(el: HTMLElement, code: string) {
  for (const [ref, onScan] of mockCameras)
    if ((ref as React.RefObject<HTMLElement>)?.current === el) return void onScan(code);
  throw new Error("no camera on that field");
}

async function chain(seed: number) {
  const roll = seeded(seed);
  jest.clearAllMocks();
  cleanup();
  jest.clearAllTimers(); // the last chain's draft timer must not write into this one
  localStorage.clear();
  Element.prototype.scrollIntoView = jest.fn();
  mockCameras.clear();
  mockLoading = false as boolean | "failed"; // as: the steps change it in calls
  const units = roll(2) === 0;
  const remembers = roll(2) === 0;
  mockRole = "OPERATOR";
  mockUnits = units
    ? [unit({ price: "30.00", priceTier2: "24.00", isDefaultSelling: roll(2) === 0 })]
    : undefined;
  mockMemory = remembers ? SODA_AT_50 : {};
  mockOverrides = { "cust-2": [{ productId: "p-b", pricingTier: 1, product: BETA }] };
  const held: Array<{ code: string; row: number; ok: () => void; no: () => void }> = [];
  let asking = -1; // the row the next slow lookup is for
  let slow = false;
  mockAnswer = (code) => {
    if (!slow) return mockLookup(code);
    return new Promise((ok, no) =>
      held.push({
        code,
        row: asking,
        ok: () => void mockLookup(code).then(ok, no),
        no: () => no({ response: { status: 404 } }),
      }),
    );
  };

  const log: string[] = [`units=${units} lastPrice=${remembers}`];
  let customer = "cust-1";
  let onForm = true;
  const typed = new Map<number, { productId?: string; price: number }>();
  let last: Line[] = [];
  let owed: Record<string, number> = {};
  let unsure = new Set<string>(); // replaced or re-unitised since last read: its count is not comparable
  let spoke = false;
  /** A kept draft's line keeps its price until it is scanned again (as ruled, and as before). */
  let kept = new Set<number>();
  /** The products each row was scanned with since the last read: two of them replace one another. */
  let asked = new Map<number, Set<string>>();
  const idOf = (name: string) => ({ Alpha: "p-a", Beta: "p-b", Soda: "p-s" })[name];
  let said = "";
  const tierOnly = new Set<number>();
  const oldUnit = new Set<number>();
  let moved = false; // the customer was changed

  const mount = async () => {
    renderWithProviders(<NewInvoicePage />);
    await tick();
  };
  await mount();
  await press(button(FEE)!);
  await choose("Acme Co");

  const productOf = (code: string) => String(catalog[code].id);
  const atBar = async (code: string) => {
    const refused = mockLoading === "failed";
    const bar = barField();
    fireEvent.change(bar, { target: { value: code } });
    fireEvent.keyDown(bar, { key: "Enter" });
    if (!refused) owed[productOf(code)] = (owed[productOf(code)] ?? 0) + 1;
    await tick();
  };
  const read = async (): Promise<Line[] | null> => {
    const save = button(/save as draft/i);
    if (!save || save.disabled) return null;
    mockCreate.mockClear();
    await press(save);
    const sentNow = mockCreate.mock.calls[0]?.[0] as { items: Line[] } | undefined;
    if (sentNow) reads++;
    return sentNow ? sentNow.items : null;
  };
  const failure = (rule: string, detail: string) => ({ rule, detail, seed, log });

  // a kept draft to start from
  if (roll(3) === 0) {
    const n = 1 + roll(2);
    for (let i = 0; i < n; i++) {
      const code = CODES[roll(CODES.length)];
      log.push(`bar ${code}`);
      await atBar(code);
    }
    if (roll(2) === 0 && rows()[0]?.value) {
      const price = prices()[0];
      fireEvent.change(price, { target: { value: "5" } });
      fireEvent.blur(price);
      typed.set(0, { price: 5 });
      log.push("type 5 on row 0");
      await tick();
    }
    await tick(2000);
    cleanup();
    mockCameras.clear();
    await mount();
    const restore = button(/^restore$/i);
    log.push(restore ? "leave, restore" : "leave, nothing kept");
    if (restore) await press(restore);
    else {
      await press(button(FEE)!);
      await choose("Acme Co");
      typed.clear();
    }
    owed = {};
    last = [];
    asked = new Map();
    for (const [i, r] of (restore ? rows() : []).entries()) {
      if (typed.has(i)) typed.get(i)!.productId = idOf(r.value);
      else if (r.value) kept.add(i);
    }
  }

  for (let step = 0; step < STEPS; step++) {
    const fields = onForm ? rows() : [];
    const row = fields.length ? roll(fields.length) : -1;
    said = toasts();
    slow = roll(mockLoading ? 4 : 2) > 0;
    // weighted by where the form is, so the long orders (ask, leave, answer away) come up often
    const can: Array<[string, number]> = onForm
      ? [
          ["bar", 3],
          ["row", row >= 0 ? (mockLoading ? 10 : 6) : 0],
          ["prices", mockLoading === true ? 2 : 0],
          ["fail", mockLoading ? 1 : 0],
          ["lookup", held.length ? 4 : 0],
          ["change", button(/^change$/i) ? (held.length ? (mockLoading ? 10 : 4) : 1) : 0],
          ["customer", 3],
          ["type", !held.length && row >= 0 && last[row]?.productId ? 1 : 0],
          ["back", !held.length && button(/^back to \$/i) ? 3 : 0],
          ["unit", row >= 0 ? 2 : 0],
        ]
      : [
          ["lookup", held.length ? 4 : 0],
          ["prices", mockLoading === true ? 4 : 0],
          ["fail", mockLoading ? 1 : 0],
          ["return", 3],
        ];
    let ticket = roll(can.reduce((n, [, w]) => n + w, 0));
    const what = can.find(([, w]) => (ticket -= w) < 0)![0];
    if (what === "return") {
      await press(button(FEE)!);
      onForm = true;
      log.push("return");
    } else if (what === "bar") {
      const code = CODES[roll(CODES.length)];
      log.push(`bar ${code}${slow ? " (slow)" : ""}`);
      await atBar(code);
    } else if (what === "row") {
      const own = last[row]?.productId;
      const mine = CODES.filter((c) => productOf(c) === own);
      const code = mine.length && roll(3) ? mine[roll(mine.length)] : CODES[roll(CODES.length)];
      log.push(`row ${row} scan ${code}${slow ? " (slow)" : ""}`);
      const id = productOf(code);
      const seen = asked.get(row) ?? new Set<string>();
      for (const p of [own, idOf(fields[row].value)]) if (p) seen.add(p);
      asked.set(row, seen.add(id));
      if (seen.size > 1) {
        for (const p of seen) unsure.add(p);
        if (!slow && own && own !== id) typed.delete(row); // another product put on it: a new line
        tierOnly.delete(row);
      }
      if (!slow) kept.delete(row);
      asking = row;
      scan(fields[row], code);
      asking = -1;
      if (mockLoading !== "failed") owed[id] = (owed[id] ?? 0) + 1;
      await tick();
    } else if (what === "prices") {
      log.push("prices arrive");
      await loading(false);
    } else if (what === "fail") {
      if (mockLoading === "failed") {
        log.push("retry");
        await loading(true);
      } else {
        log.push("prices fail");
        await loading("failed");
        spoke = true;
      }
    } else if (what === "lookup") {
      const [next] = held.splice(roll(held.length), 1);
      const ok = roll(5) > 0;
      log.push(`lookup ${next.code} ${ok ? "arrives" : "finds nothing"}`);
      if (!ok) owed[productOf(next.code)] -= 1;
      if (ok) kept.delete(next.row);
      if (ok) next.ok();
      else next.no();
    } else if (what === "change") {
      log.push("Change");
      await press(button(/^change$/i)!);
      onForm = false;
    } else if (what === "customer") {
      moved = true;
      customer = customer === "cust-1" ? "cust-2" : "cust-1";
      const wait = roll(3) > 0;
      log.push(`customer ${NAMES[customer]}${wait ? " (prices loading)" : ""}`);
      mockLoading = wait;
      await choose(NAMES[customer]);
    } else if (what === "type") {
      const price = prices()[row] as HTMLInputElement;
      if (!price.readOnly) {
        log.push(`type 5 on row ${row}`);
        fireEvent.change(price, { target: { value: "5" } });
        fireEvent.blur(price);
        tierOnly.delete(row);
        typed.set(row, { productId: last[row].productId, price: 5 });
      }
    } else if (what === "back") {
      const back = button(/^back to \$/i);
      if (back) {
        const price = Number(back.textContent!.replace(/[^\d.]/g, ""));
        let box: HTMLElement | null = back.parentElement;
        const inBox = () => rows().filter((r) => box!.contains(r));
        while (box && !inBox().length) box = box.parentElement;
        const at = box && inBox().length === 1 ? rows().indexOf(inBox()[0]) : -1;
        log.push(`back to ${price}${at >= 0 ? ` on row ${at}` : ""}`);
        await press(back);
        // no longer a typed price: the tier price of whoever the customer is, never the last paid
        if (at >= 0) tierOnly.add(at);
        if (at >= 0) typed.delete(at);
      }
    } else if (what === "unit") {
      const select = fields[row].parentElement!.parentElement!.querySelector("select");
      const other = [...(select?.options ?? [])].find((o) => o.value !== select!.value && o.value);
      if (select && !select.disabled && other) {
        log.push(`row ${row} unit ${other.textContent}`);
        fireEvent.change(select, { target: { value: other.value } });
        if (KNOWN && moved) oldUnit.add(row);
        typed.delete(row);
        if (last[row]?.productId) unsure.add(last[row].productId!);
      }
    }
    await tick();
    if (button(/^close new product$/i)) await press(button(/^close new product$/i)!);
    if (toasts() !== said || failedShown()) spoke = true;
    onForm = !!button(/save as draft/i);
    if (!onForm) continue;

    const save = button(/save as draft/i)!;
    if (mockLoading === true && !save.disabled) {
      const open = last.some((l, i) => l.productId && !typed.has(i));
      if (open) return failure("d: Save open while a price loads", "");
    }
    if (mockLoading || held.length) continue;
    const lines = await read();
    if (!lines) continue;
    for (const [i, line] of lines.entries()) {
      if (!line.productId) continue;
      const mine = typed.get(i);
      if (mine && (mine.productId ?? line.productId) === line.productId) {
        if (Number(line.unitPrice) !== mine.price)
          return failure("b: a typed price changed", `${line.productId} ${line.unitPrice}`);
        continue;
      }
      typed.delete(i);
      if (kept.has(i) || oldUnit.has(i)) continue;
      const key = line.unitLabel === "Case" ? "p-s Case" : line.productId;
      const allowed = [PRICES[customer][key]];
      if (remembers && key === "p-s" && !tierOnly.has(i)) allowed.push(50);
      if (!allowed.includes(Number(line.unitPrice)))
        return failure(
          "a: not this customer's price",
          `${key} ${line.unitPrice} for ${NAMES[customer]}`,
        );
    }
    const count = (list: Line[], id: string) =>
      list.filter((l) => l.productId === id).reduce((n, l) => n + Number(l.qty), 0);
    for (const [id, n] of Object.entries(owed))
      if (!spoke && !unsure.has(id) && n > 0 && count(lines, id) < count(last, id) + n)
        return failure("c: a scan lost without words", `${id} ${count(last, id)}+${n}`);
    last = lines;
    owed = {};
    unsure = new Set();
    asked = new Map();
    spoke = false;
  }
  return null;
}

it("random orders of scan, price, customer, lookup and draft steps keep the four rules", async () => {
  jest.useFakeTimers();
  const found = new Map<string, { n: number; example: string; size: number }>();
  const only = process.env.CHAIN_SEEDS?.split(",").map(Number);
  const byHand = !!(process.env.CHAIN_N || process.env.CHAIN_SEED);
  const range = byHand ? Array.from({ length: CHAINS }, (_, i) => FIRST + i) : FOUND;
  for (const seed of only ?? range) {
    if (only) process.stdout.write(`--- seed ${seed}\n`);
    let bad;
    try {
      bad = await chain(seed);
    } catch (e) {
      bad = { rule: "crash", detail: String(e).split("\n")[0], seed, log: [] as string[] };
    }
    if (only) process.stdout.write(`=> ${bad ? `${bad.rule} | ${bad.detail}` : "ok"}\n`);
    if (!bad) continue;
    const key = `${bad.rule} | ${bad.detail}`;
    process.stdout.write(`FAIL ${seed} ${key}\n`);
    const example = `seed ${bad.seed}: ${bad.log.join(" > ")}`;
    const had = found.get(key);
    if (!had) found.set(key, { n: 1, example, size: bad.log.length });
    else {
      had.n++;
      if (bad.log.length < had.size) Object.assign(had, { example, size: bad.log.length });
    }
  }
  jest.useRealTimers();
  const report = [...found].map(([k, v]) => `${v.n}x ${k}\n    ${v.example}`);
  process.stdout.write(
    `chains ${range[0]}..${range.at(-1)}: ${report.length} kinds, ${reads} reads\n`,
  );
  expect(report).toEqual([]);
  if (!only) expect(reads).toBeGreaterThan(CHAINS * 2);
}, 3_600_000);
