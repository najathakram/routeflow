import * as React from "react";
import { fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import MovementsPage from "./page";

/** W-3786: the unit cost, a purchase charge and a cost repair's note follow the eye, on the page and in its file. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/inventory/movements",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/hooks/useUrlPage", () => ({
  useUrlPage: () => [1, jest.fn()],
  useClampPage: jest.fn(),
}));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: { data: [] } }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));

const move = (id: string, type: string, over: Record<string, unknown>) => ({
  id,
  type,
  quantity: 1,
  createdAt: "2026-09-05T15:00:00.000Z",
  product: { id: "p1", name: "Acme Soda", sku: "SODA-1" },
  ...over,
});
const COUNT_NOTE = "Stock count STOCK_COUNT-3f2b8c1e-5d47-4a90-9c6e-7b1d2e8f4a05";
const TYPED = "Stock count 5.20";
const mockMoves = [
  move("m1", "PURCHASE", { unitCost: "17.4321", notes: "3 on the dock" }),
  move("m2", "LANDED_COST", { quantity: 0, costValue: "88.15" }),
  move("m3", "COST_BASIS", { quantity: 0, unitCost: "4.1", notes: "5.23 -> 4.1" }),
  move("m4", "PURCHASE", { unitCost: "0" }),
  move("m5", "COST_BASIS", { quantity: 0, unitCost: "6.5", notes: COUNT_NOTE }),
  move("m6", "COST_BASIS", { quantity: 0, unitCost: "5.2", notes: TYPED }),
];
jest.mock("@/lib/api/inventory", () => ({
  useStockMovements: () => ({
    isLoading: false,
    data: { data: mockMoves, meta: { total: 6, page: 1, limit: 50, totalPages: 1 } },
  }),
}));

// As the server writes it: byte-order mark, CRLF, quoted commas and line breaks, one tail line
const FILE =
  "\uFEFFDate,Type,Product,SKU,Unit,Quantity,Unit cost,Stock after,Supplier,Reference,Performed by,Notes\r\n" +
  '2026-09-05,PURCHASE,"Acme ""Soda"", 12oz",SODA-1,case,-3,17.4321,9,,,pat,"3 on\nthe dock"\r\n' +
  "2026-09-05,COST_BASIS,Acme Soda,SODA-1,case,0,4.1,9,,,pat,5.23 -> 4.1\r\n" +
  `2026-09-05,COST_BASIS,Acme Soda,SODA-1,case,0,6.5,9,,,pat,${COUNT_NOTE}\r\n` +
  `2026-09-05,COST_BASIS,Acme Soda,SODA-1,case,0,5.2,9,,,pat,${TYPED}\r\n` +
  // Text the server's own guard leaves as it is, or has already guarded
  "2026-09-05,PURCHASE,Acme Soda,-100-20,case,1,2.5,9,+1 555 123 4567,-5 (3),+ 5,\r\n" +
  "2026-09-05,PURCHASE,Acme Soda,'=1+1,case,1,,9,,,pat,\r\n" +
  "# truncated at 4 rows\r\n";
const mockFile = new Blob([FILE]);
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a) },
}));

const FIGURES = ["$17.4321", "$88.15", "$4.1000", "$0.0000", "5.23"];
const open = (page: { start?: "hidden" | "shown"; mayShow?: boolean }) =>
  renderWithProviders(
    <CostPage {...page}>
      <MovementsPage />
    </CostPage>,
  ).container;

const readBlob = (b: Blob) =>
  new Promise<string>((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.readAsText(b);
  });
const saved: Blob[] = [];
beforeEach(() => {
  saved.length = 0;
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({ data: url.endsWith("export.csv") ? mockFile : {} }),
  );
  URL.createObjectURL = jest.fn((b: Blob) => (saved.push(b), "blob:x")) as never;
  URL.revokeObjectURL = jest.fn();
  jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it("hidden: no figure in the page, plain notes stay; the eye brings the figures", () => {
  const html = open({ start: "hidden" });
  for (const f of FIGURES) expect(html.innerHTML).not.toContain(f);
  expect(html.innerHTML).toContain("3 on the dock");
  fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
  for (const f of FIGURES) expect(html.innerHTML).toContain(f);
});

it("starts shown: every figure as before", () => {
  const html = open({ start: "shown" });
  for (const f of FIGURES) expect(html.innerHTML).toContain(f);
});

it("no right to see costs: no eye and no figure", () => {
  const html = open({ mayShow: false });
  expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
  for (const f of FIGURES) expect(html.innerHTML).not.toContain(f);
});

/** The count's own note names no cost, so nobody loses it; a cost typed after the same words stays covered. */
it.each([
  ["costs hidden", { start: "hidden" as const }],
  ["no right to see costs", { mayShow: false }],
])(
  "%s: the note a stock count writes stays readable, on the page and in the file",
  async (_, page) => {
    const html = open(page);
    expect(screen.getByText(COUNT_NOTE)).toBeInTheDocument();
    for (const f of [TYPED, "5.23"]) expect(html.innerHTML).not.toContain(f);
    fireEvent.click(screen.getByTestId("movements-export-button"));
    await waitFor(() => expect(saved).toHaveLength(1));
    const file = await readBlob(saved[0]);
    expect(file).toContain(`0,,9,,,pat,${COUNT_NOTE}\r\n`);
    for (const f of [TYPED, "5.23"]) expect(file).not.toContain(f);
  },
);

it("the file follows the eye: hidden blanks the cost cells and changes nothing else", async () => {
  open({ start: "hidden" });
  fireEvent.click(screen.getByTestId("movements-export-button"));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).not.toBe(mockFile);
  expect(await readBlob(saved[0])).toBe(
    (await readBlob(mockFile))
      .replace("17.4321", "")
      .replace("0,4.1,9", "0,,9")
      .replace("5.23 -> 4.1", "")
      .replace("0,6.5,9", "0,,9")
      .replace("0,5.2,9", "0,,9")
      .replace(TYPED, "")
      .replace("1,2.5,9", "1,,9"),
  );
});

it("the file follows the eye: shown is the server's own file", async () => {
  open({ start: "shown" });
  fireEvent.click(screen.getByTestId("movements-export-button"));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toBe(mockFile);
});
