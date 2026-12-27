import * as React from "react";
import { act, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/**
 * W-2995, the class: whatever was done to the form, reopening shows the same bill and Create sends the same bill.
 * 300 seeded random walks, compared with what was on screen: nothing moves, whatever the product did meanwhile.
 */

const mockPush = jest.fn();
let mockQuery = "tab=inventory";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
let mockUser: { id: string; tenantSlug?: string | null } | null;
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  getStoredUser: () => mockUser,
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockPost = jest.fn();
let mockProduct: any;
let mockPrefs: any = {};
let mockSuppliers: any[];
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (u: string) => mockGet(u),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  usePreferences: () => ({ data: mockPrefs }),
  useSavePreferences: () => ({ mutate: jest.fn() }),
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [mockProduct],
    },
  }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
const mockPo = {
  id: "po1",
  poNumber: "PO-1",
  supplier: { id: "s1", name: "Acme Supply" },
  items: [],
};
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({
    data: mockSuppliers,
  }),
  usePurchaseOrders: () => ({ data: { data: [mockPo] } }),
  usePurchaseOrder: (id: string | null) => ({ data: id ? mockPo : undefined }),
}));

let mockRead: "ok" | "slow" | "fail";
const mockGet = (u: string): Promise<unknown> => {
  if (u.startsWith("/products/barcode/"))
    return Promise.resolve({
      data: { ...mockProduct, scanMatch: { levels: [u.includes("UNIT") ? "UNIT" : "BOX"] } },
    });
  if (u !== "/products/p1") return Promise.resolve({ data: {} });
  if (mockRead === "slow") return new Promise(() => {});
  if (mockRead === "fail") return Promise.reject(new Error("offline"));
  return Promise.resolve({ data: mockProduct });
};

const supplierList = [
  { id: "s1", name: "Acme Supply" },
  { id: "s2", name: "Acme Wholesale", defaultTerms: "Net 30" },
];
const product = (cost: number, units: number) => ({
  id: "p1",
  name: "Acme Bag",
  unit: "case",
  averageCost: String(cost),
  unitsPerBox: units,
  pricePerUnit: "60",
});

const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (text: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
const all = <T extends Element = HTMLInputElement>(css: string) =>
  [...dialog().querySelectorAll<T & Element>(css)] as T[];
const fields = () =>
  all<HTMLInputElement>("input:not([type=file]), select, textarea").map((e) => e.value);
const set = (el: Element | undefined, value: string) =>
  el && fireEvent.change(el, { target: { value } });

async function open() {
  await act(async () => {
    fireEvent.click(button("New bill"));
  });
  await tick();
}
async function close() {
  fireEvent.click(button("Cancel"));
  await waitFor(() => expect(dialog()).toBeNull());
}
/** What Create would send now (the server refuses, so the bill stays), or null when the form holds it back. */
async function sent() {
  mockPost.mockClear();
  await act(async () => {
    fireEvent.click(button("Create bill"));
  });
  await tick();
  return mockPost.mock.calls.find((c) => c[0] === "/vendor-bills")?.[1] ?? null;
}

describe("a kept bill, 300 random walks", () => {
  beforeEach(() => {
    localStorage.clear();
    mockUser = { id: "u1", tenantSlug: "acme" };
  });
  let n = 0;
  const rnd = (k: number) => {
    n = (n * 48271) % 2147483647;
    return n % k;
  };
  const any = <T,>(list: T[]) => list[rnd(list.length)];

  const lines = () => all('[placeholder^="Search product"]');
  const ops: Array<() => unknown> = [
    () => set(any(all('input[type="number"]')), String(1 + rnd(40))),
    () => set(any(all("textarea")), `note ${rnd(99)}`),
    () => {
      const select = any(all<HTMLSelectElement>("select"));
      set(select, any([...(select?.options ?? [])].map((o) => o.value)));
    },
    () => set(any(all('input[type="date"]')), `2027-0${1 + rnd(8)}-1${rnd(9)}`),
    // Words typed over a picked product are a search, not the line's value.
    () => set(any(lines().filter((l) => l.value !== "Acme Bag")), `Freight ${rnd(9)}`),
    async () => {
      const field = any(lines());
      if (!field) return;
      fireEvent.focus(field);
      const option = document.querySelector('[role="option"]');
      if (option) fireEvent.mouseDown(option);
      await tick();
    },
    async () => {
      const box = dialog().querySelector('[placeholder^="Scan barcode"]');
      if (!box || lines().length > 3) return;
      fireEvent.change(box, { target: { value: any(["CASE-1", "UNIT-1"]) } });
      fireEvent.keyDown(box, { key: "Enter" });
      await tick();
    },
    () => lines().length < 3 && fireEvent.click(button("Add Item")),
  ];

  /** Most walked bills must be complete enough to send: fill what holds one back. */
  async function complete() {
    const supplier = all<HTMLSelectElement>("select")[0];
    if (!supplier.value) set(supplier, any(["s1", "s2"]));
    for (let i = 0; i < lines().length; i++) {
      if (!lines()[i].value) set(lines()[i], `Freight ${rnd(9)}`);
      const cost = all('input[placeholder="0.00"]')[i];
      if (cost && !cost.value) set(cost, String(1 + rnd(40)));
      await tick();
    }
  }

  let sendable = 0;
  it.each([1, 2, 3, 4, 5, 6])(
    "seed %i: 50 walks",
    async (seed) => {
      n = seed * 7919;
      mockRead = "ok";
      mockProduct = product(2.5, 12);
      mockSuppliers = supplierList;
      mockPost.mockImplementation((url: string) =>
        url === "/vendor-bills"
          ? Promise.reject(
              Object.assign(new Error("x"), { response: { status: 400, data: { message: "no" } } }),
            )
          : Promise.resolve({ data: { duplicate: null } }),
      );
      let page = renderWithProviders(<VendorBillsPage />);
      await open();
      for (let walk = 0; walk < 50; walk++) {
        if (rnd(8) === 0 && button("Start empty")) {
          fireEvent.click(button("Start empty"));
          await tick();
        }
        for (let k = 1 + rnd(3); k > 0; k--) {
          await any(ops)();
          await tick();
        }
        if (rnd(10)) await complete();
        const shown = fields();
        const body = await sent();
        if (body) sendable++;
        // What the reopened form meets: the product and supplier answers, on time or not at all.
        mockRead = any(["ok", "slow", "fail"]);
        const changed = rnd(6) === 0;
        if (changed)
          mockProduct = {
            ...product(any([2, 2.5, 3]), any([1, 12, 24])),
            unit: any(["case", "piece"]),
          };
        const lateSuppliers = rnd(6) === 0;
        if (lateSuppliers) mockSuppliers = [];
        const reload = rnd(8) === 0;
        if (reload) {
          page.unmount();
          page = renderWithProviders(<VendorBillsPage />);
          await waitFor(() => expect(button("New bill")).toBeDefined());
        } else await close();
        await open();
        const at = `seed ${seed}, walk ${walk}, read ${mockRead}`;
        if (lateSuppliers) {
          mockSuppliers = supplierList;
          await close();
          await open();
        }
        expect([at, fields()]).toEqual([at, shown]);
        expect([at, await sent()]).toEqual([at, body]);
      }
      page.unmount();
    },
    300_000,
  );

  it("most of those bills could be sent", () => expect(sendable).toBeGreaterThan(210));
});
