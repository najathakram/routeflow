import * as React from "react";
import * as fs from "fs";
import { normalizeScanCode } from "@routeflow/scanning";
import userEvent from "@testing-library/user-event";
import { act, cleanup, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import HeadPage from "./page";
import MasterPage from "./zz-r4784-master-page";
import CurePage from "./zz-r4784-cure-page";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
let mockRole: string | null = null;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockRole ? { id: "u1", role: mockRole, tenantSlug: "acme" } : null }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-1", businessName: "Acme One", pricingTier: 2 },
        { id: "cust-2", businessName: "Acme Two", pricingTier: 1 },
      ],
    },
  }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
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
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const A = "1000000000009"; // Alpha
const B = "012345678905"; // Beta (UPC-A, leading zero)
const C = "45678905"; // Gamma, 8 digits
const SP = "2000000000024"; // Soda pack
const SU = "2000000000017"; // Soda unit
const cat: Record<string, any> = {
  [A]: { id: "p-a", name: "Alpha", pricePerUnit: "4.00", priceTier2: "3.00" },
  [B]: { id: "p-b", name: "Beta", pricePerUnit: "7.00", priceTier2: "7.00" },
  [C]: { id: "p-g", name: "Gamma", pricePerUnit: "2.00", priceTier2: "2.00" },
  [SP]: {
    id: "p-s",
    name: "Soda",
    pricePerUnit: "60.00",
    priceTier2: "60.00",
    unitsPerBox: 24,
    scanMatch: { levels: ["BOX"] },
  },
  [SU]: {
    id: "p-s",
    name: "Soda",
    pricePerUnit: "60.00",
    priceTier2: "60.00",
    unitsPerBox: 24,
    scanMatch: { levels: ["UNIT"] },
  },
};
let mockLed = false;
let mockHold = false;
let mockWaiting: Array<{ code: string; go: (fail?: boolean) => void }> = [];
function mockAnswer(code: string): Promise<unknown> {
  const s = normalizeScanCode(code).find((c) => cat[c]);
  return s
    ? Promise.resolve({ data: { barcode: s, ...cat[s] } })
    : Promise.reject({ response: { status: 404 } });
}
const mockGet = jest.fn((url: string): Promise<unknown> => {
  if (url === "/settings")
    return Promise.resolve({ data: mockLed ? { invoiceLed: true, invoiceStartMode: "sale" } : {} });
  if (!url.startsWith("/products/barcode/")) return Promise.resolve({ data: {} });
  const code = decodeURIComponent(url.split("/").pop()!);
  if (!mockHold) return mockAnswer(code);
  return new Promise((ok, no) =>
    mockWaiting.push({
      code,
      go: (fail) => (fail ? no({ message: "timeout" }) : void mockAnswer(code).then(ok, no)),
    }),
  );
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

type U = ReturnType<typeof userEvent.setup>;
const bar = () => screen.getByPlaceholderText(/scan barcode, or type product name/i);
const price = (n = 0) => screen.getAllByLabelText("Unit price")[n] as HTMLInputElement;
const qty = (n = 0) => screen.getAllByLabelText("Qty")[n] as HTMLInputElement;
const packs = () =>
  screen.getByTitle("Extra pieces").parentElement!.querySelector("input")! as HTMLInputElement;
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 80))));
/** Answer everything waiting (and what that asks next) while still holding new user lookups. */
async function answer(fail = false) {
  for (let k = 0; k < 12 && mockWaiting.length; k++) {
    const now = mockWaiting.splice(0);
    await act(async () => {
      now.forEach((w) => w.go(fail));
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}
const boxes = () => ({
  price: screen.queryAllByLabelText("Unit price").map((e: any) => e.value),
  qty: screen.queryAllByLabelText("Qty").map((e: any) => e.value),
  names: screen.queryAllByPlaceholderText("Description / product…").map((e: any) => e.value),
});
async function open(
  Page: React.ComponentType,
  codes: string[],
  basis = "fee",
  customer = "Acme Two",
) {
  const user = userEvent.setup();
  renderWithProviders(<Page />);
  await user.click(
    await screen.findByRole("button", {
      name: basis === "sale" ? /^new invoice/i : /^fee or correction \(no products\)$/i,
    }),
  );
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(customer));
  for (const c of codes) {
    await user.type(bar(), `${c}{Enter}`);
    await settle();
  }
  return user;
}
async function save(user: U) {
  const b =
    screen.queryByRole("button", { name: /save as draft/i }) ??
    screen.getByRole("button", { name: /issue invoice/i });
  await user.click(b);
  await settle();
  const call = [...mockCreate.mock.calls, ...mockSale.mock.calls].pop();
  if (!call) return { sent: null, disabled: (b as HTMLButtonElement).disabled };
  expect(JSON.stringify(call[0])).not.toContain("handPriced");
  return (call[0].items as any[]).map((i) => {
    const n = Object.values(cat).find((p) => p.id === i.productId)?.name ?? i.description ?? i.name;
    return `${n} ${i.qty} @ ${i.unitPrice}${i.boxes !== undefined ? ` (${i.boxes}+${i.pieces})` : ""}${i.discount ? ` -${i.discount}` : ""}${i.taxRate ? ` tax` : ""}`;
  });
}

const OUT =
  "/Users/maznahamanullah/code/routeflow/local-assets/mac-lead-scratch/w3205/read/b/out.jsonl";
const row = (o: object) => fs.appendFileSync(OUT, JSON.stringify(o) + "\n");

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockLed = false;
  mockHold = false;
  mockWaiting = [];
  mockRole = null;
  Element.prototype.scrollIntoView = jest.fn();
});
afterEach(() => cleanup());

/** n scans of one code, each answer landing while the next scan is half typed. */
async function rhythm(user: U, code: string, n: number, at = 6) {
  mockHold = true;
  await user.keyboard(`${code}{Enter}`);
  for (let k = 1; k < n; k++) {
    await user.keyboard(code.slice(0, at));
    await answer();
    await user.keyboard(`${code.slice(at)}{Enter}`);
  }
  await answer();
  mockHold = false;
  await settle();
}
/** n scans, each answered before the next starts. */
async function calm(user: U, code: string, n: number) {
  for (let k = 0; k < n; k++) {
    await user.keyboard(`${code}{Enter}`);
    await settle();
  }
}

const cases: Array<[string, (Page: React.ComponentType) => Promise<unknown>]> = [
  [
    "calm: price box, Beta on invoice, 3 scans => 4",
    async (P) => {
      const u = await open(P, [A, B]);
      await u.click(price());
      await calm(u, B, 3);
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "rhythm: price box, Beta NOT on invoice, 5 scans => 5",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await rhythm(u, B, 5);
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "rhythm: price box, Beta on invoice, 5 scans => 6",
    async (P) => {
      const u = await open(P, [A, B]);
      await u.click(price());
      await rhythm(u, B, 5);
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "rhythm: price box of Alpha, scanning Alpha itself 3 => 4",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await rhythm(u, A, 3);
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "rhythm: own count box, Alpha 3 scans => 4",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(qty());
      await rhythm(u, A, 3);
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "rhythm: own pack box, Soda 3 scans => 4 packs",
    async (P) => {
      const u = await open(P, [SP]);
      await u.click(packs());
      await rhythm(u, SP, 3);
      return { sent: await save(u) };
    },
  ],
  [
    "rhythm on New invoice (sale), Beta on invoice, 3 scans => 4",
    async (P) => {
      const u = await open(P, [A, B], "sale");
      await u.click(price());
      await rhythm(u, B, 3);
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "scan bar lookup of Beta answers while Gamma is being scanned in Alpha's price => Beta 2, Gamma 1",
    async (P) => {
      const u = await open(P, [A, B]);
      mockHold = true;
      await u.type(bar(), `${B}{Enter}`);
      await u.click(price());
      await u.keyboard(C.slice(0, 4));
      await answer();
      await u.keyboard(`${C.slice(4)}{Enter}`);
      await answer();
      mockHold = false;
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "both orders: B then C fast in price box, answers after",
    async (P) => {
      const u = await open(P, [A, B]);
      mockHold = true;
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      await u.keyboard(`${C}{Enter}`);
      const w = mockWaiting.splice(0);
      for (const x of w.reverse()) await act(async () => x.go());
      await answer();
      mockHold = false;
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "customer changed during the lookup (One: 3.00, Two: 4.00) => Alpha 4",
    async (P) => {
      const u = await open(P, [A], "fee", "Acme One");
      const start = boxes();
      mockHold = true;
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      await u.click(screen.getByRole("button", { name: /remove customer/i }));
      await u.click(screen.getByPlaceholderText(/search customers/i));
      await u.click(await screen.findByText("Acme Two"));
      await settle();
      await answer();
      mockHold = false;
      await settle();
      return { start: start.price, ...boxes(), sent: await save(u) };
    },
  ],
  [
    "control: customer changed with no scan",
    async (P) => {
      const u = await open(P, [A], "fee", "Acme One");
      await u.click(screen.getByRole("button", { name: /remove customer/i }));
      await u.click(screen.getByPlaceholderText(/search customers/i));
      await u.click(await screen.findByText("Acme Two"));
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "free item: 0 typed, then Beta scanned => Alpha 0",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`0${B}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "free item: 0 typed, then Gamma (8 digits) scanned => Alpha 0",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`0${C}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "free item: 0 typed, then A-form 13 digit",
    async (P) => {
      const u = await open(P, [B]);
      await u.click(price());
      await u.keyboard(`0${A}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "0.00 typed, then Gamma",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`0.00${C}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "6 typed in count, Gamma scanned => Alpha 6",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(qty());
      await u.keyboard(`6${C}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "discount box: 1.25 then Gamma",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(screen.getByLabelText("Line discount"));
      await u.keyboard(`1.25${C}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "two Enters",
    async (P) => {
      const u = await open(P, [A]);
      mockHold = true;
      await u.click(price());
      await u.keyboard(`${B}{Enter}{Enter}`);
      await answer();
      mockHold = false;
      await settle();
      return {
        ...boxes(),
        focus: (document.activeElement as any)?.placeholder ?? document.activeElement?.tagName,
        sent: await save(u),
      };
    },
  ],
  [
    "two Enters twice",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`${B}{Enter}{Enter}`);
      await settle();
      await u.keyboard(`${B}{Enter}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "Tab suffix",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`${B}{Tab}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "timeout",
    async (P) => {
      const u = await open(P, [A]);
      mockHold = true;
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      await answer(true);
      mockHold = false;
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "first times out, second answers",
    async (P) => {
      const u = await open(P, [A]);
      mockHold = true;
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      await u.keyboard(`${C}{Enter}`);
      const [x, y] = mockWaiting.splice(0);
      await act(async () => {
        x?.go(true);
        y?.go();
      });
      await answer();
      mockHold = false;
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "save during lookup, then answer, screen after",
    async (P) => {
      const u = await open(P, [A], "sale");
      mockHold = true;
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      const sent = await save(u);
      await act(async () => {
        const o = mockSale.mock.calls[0]?.[1];
        o?.onError?.({ response: { status: 500, data: {} } });
      });
      await answer();
      mockHold = false;
      await settle();
      return { sent, screen: boxes() };
    },
  ],
  [
    "pack/unit toggle during the lookup, count box",
    async (P) => {
      const u = await open(P, [SP]);
      mockHold = true;
      await u.click(packs());
      await u.keyboard(`${B}{Enter}`);
      const t = screen
        .getAllByRole("button")
        .filter((b) => /^(piece|unit|pc|pcs|each)s?$/i.test(b.textContent ?? ""));
      if (t[0]) await u.click(t[0]);
      await answer();
      mockHold = false;
      await settle();
      return { toggled: t.length, sent: await save(u) };
    },
  ],
  [
    "pieces box: 5 typed then Gamma",
    async (P) => {
      const u = await open(P, [SP]);
      await u.click(screen.getByTitle("Extra pieces"));
      await u.keyboard(`5${C}{Enter}`);
      await settle();
      return { sent: await save(u) };
    },
  ],
  [
    "LED fee form (no products): scan in the fee's price box",
    async (P) => {
      mockLed = true;
      mockRole = "SUPER_ADMIN";
      const user = userEvent.setup();
      renderWithProviders(<P />);
      await user.click(await screen.findByRole("button", { name: /fee or correction/i }));
      await settle();
      const again = screen.queryAllByRole("button", { name: /^fee or correction/i });
      if (again.length && !screen.queryByPlaceholderText(/search customers/i))
        await user.click(again[0]);
      if (!screen.queryByLabelText("Line discount")) {
        const f = screen.queryAllByRole("button", { name: /fee or correction/i });
        if (f[0]) await user.click(f[0]);
      }
      await user.click(await screen.findByPlaceholderText(/search customers/i));
      await user.click(await screen.findByText("Acme Two"));
      const title = () =>
        screen
          .getAllByRole("heading")
          .map((h) => h.textContent)
          .slice(0, 2);
      const t0 = title();
      const hasBar = !!screen.queryByPlaceholderText(/scan barcode, or type product name/i);
      const desc = document.querySelector<HTMLInputElement>(
        "[placeholder*='escription'],[placeholder*='harge']",
      )!;
      await user.type(desc, "Late fee");
      await user.click(price());
      await user.keyboard(`25`);
      await user.tab();
      await user.click(price());
      await user.keyboard(`${B}{Enter}`);
      await settle();
      const after = title();
      const b = boxes();
      const said = document.body.textContent?.match(/Products go on an invoice[^.]*\./)?.[0];
      return { hasBar, t0, after, ...b, said, sent: await save(user) };
    },
  ],
  [
    "bare scan of B 12 digits (stored exactly)",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "bare 13-digit form of B",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`0${B}{Enter}`);
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ],
  [
    "scan, answered, then Enter",
    async (P) => {
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      await settle();
      const mid = price().value;
      await u.keyboard("{Enter}");
      await settle();
      return { mid, ...boxes(), sent: await save(u) };
    },
  ],
  ...[0, 1, 3, 10, 40].map((ms): [string, (P: React.ComponentType) => Promise<unknown>] => [
    `second Enter ${ms} ms after the answer`,
    async (P) => {
      const u = await open(P, [A]);
      mockHold = true;
      await u.click(price());
      await u.keyboard(`${B}{Enter}`);
      const w = mockWaiting.splice(0);
      w.forEach((x) => x.go());
      await new Promise((r) => setTimeout(r, ms));
      await u.keyboard("{Enter}");
      mockHold = false;
      await settle();
      return { ...boxes(), sent: await save(u) };
    },
  ]),
  [
    "scan in a sale charge's price",
    async (P) => {
      const u = await open(P, [A], "sale");
      await u.click(screen.getByRole("button", { name: /add a charge/i }));
      await settle();
      const n = screen.getAllByLabelText(/price|amount/i) as HTMLInputElement[];
      const last = n[n.length - 1];
      await u.click(last);
      await u.keyboard("15");
      await u.tab();
      await u.click(last);
      await u.keyboard(`${B}{Enter}`);
      await settle();
      return { label: last.getAttribute("aria-label"), value: last.value, ...boxes() };
    },
  ],
  [
    "reload draft keeps no handPriced",
    async (P) => {
      mockRole = "SUPER_ADMIN";
      const u = await open(P, [A]);
      await u.click(price());
      await u.keyboard("9");
      await u.tab();
      await act(async () => void (await new Promise((r) => setTimeout(r, 1500))));
      return {
        stored: Object.values(localStorage).join(" ").includes("handPriced"),
        len: localStorage.length,
      };
    },
  ],
];

describe.each([
  ["head", HeadPage],
  ["master", MasterPage],
  ["cure", CurePage],
] as const)("%s", (which, Page) => {
  it.each(cases)("%s", async (name, run) => {
    let r: unknown;
    try {
      r = await run(Page as any);
    } catch (e) {
      r = { error: String((e as Error).message).slice(0, 300) };
    }
    row({ which, name, r });
  });
});
