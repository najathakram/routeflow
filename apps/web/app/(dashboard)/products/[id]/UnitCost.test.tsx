import * as React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@routeflow/ui/web";
import { CostEye } from "@/components/cost/CostDisplay";
import { CostPage } from "@/test-utils/cost-page";
import { createTestQueryClient } from "@/test-utils/render";
import { setWideViewport } from "@/test-utils/viewport";
import { ProductPricesGrid } from "./ProductPricesGrid";
import { ProductUnitsCard } from "./ProductUnitsCard";
import { UNITS_V2_TESTIDS as T } from "./units-v2-testids";
import type { GridEditApi } from "./units-v2/edit/edit-types";

/** W-3923: the cost of every unit beside its selling price, in the prices grid and in the older units card. */
setWideViewport();

const LONG = "Extra long display name for a shelf unit";
const row = (ref: string, label: string, factor: number, kind: string, price: number) => ({
  ref,
  label,
  factor,
  kind,
  editable: true,
  code: null,
  cells: [1, 2, 3, 4, 5].map((tier) => ({ tier, value: price + tier, source: "auto" })),
});
const box = row("box", "Box", 10, "pack", 300);
const display = row("display", LONG, 5, "unit", 200);
const piece = row("piece", "Piece", 1, "base", 100);
let mockRows: unknown[] = [];
const unit = (id: string, label: string, factorToBase: number, price: string | null) => ({
  id,
  label,
  factorToBase,
  price,
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  isDefaultSelling: false,
  sortOrder: 0,
});
let mockUnits: unknown[] = [];
const mockUpdate = jest.fn();

jest.mock("@/lib/api/usePriceGrid", () => ({
  usePriceGrid: () => ({ data: { rows: mockRows }, isLoading: false, isError: false }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: {} }) }));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));
jest.mock("@/lib/api/product-units", () => {
  const write = (mutate: unknown) => () => ({ mutate, mutateAsync: jest.fn(), isPending: false });
  return {
    useUnitsEnabled: () => true,
    useProductUnits: () => ({ data: mockUnits, isLoading: false, isError: false }),
    useCreateProductUnit: write(jest.fn()),
    useUpdateProductUnit: (...a: []) => write(mockUpdate)(...a),
    useDeleteProductUnit: write(jest.fn()),
  };
});

const base = { id: "p1", unit: "Box", unitsPerBox: 10, pricePerUnit: "31.00" };
type Extra = { averageCost?: string | null; kind?: string; unitsPerBox?: number | null };
const VIEWS = { grid: ProductPricesGrid, card: ProductUnitsCard };
function show(view: keyof typeof VIEWS, extra: Extra, page = {}) {
  const View = VIEWS[view];
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ToastProvider>
        <CostPage start="shown" {...page}>
          <CostEye />
          <View product={{ ...base, ...extra }} />
        </CostPage>
      </ToastProvider>
    </QueryClientProvider>,
  ).container;
}

beforeEach(() => {
  mockUpdate.mockReset();
  mockRows = [box, display, piece];
  mockUnits = [unit("u-display", LONG, 5, "16.00"), unit("u-piece", "Piece", 1, null)];
});

describe("prices grid", () => {
  it("one Avg cost column before the prices, and the same figure on the phone cards", () => {
    show("grid", { averageCost: "2.00" });
    const heads = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(heads.slice(0, 4)).toEqual(["Unit", "Contains", "Avg cost", "Retail"]);
    for (const [ref, cost] of [
      ["box", "$20.00"],
      ["display", "$10.00"],
      ["piece", "$2.00"],
    ]) {
      expect(within(screen.getByTestId(T.row(ref))).getAllByRole("cell")[1]).toHaveTextContent(
        cost,
      );
      const card = screen.getByTestId(T.card(ref));
      expect(card.querySelector("dt")).toHaveTextContent("Avg cost");
      expect(card.querySelector("dd")).toHaveTextContent(cost);
    }
  });

  // W-3923 try, F1: "2 <long unit name>s" on one line made Contains 241 px and pushed Tier 5 off the edge at 1536 to 1660.
  it("from 2xl a long unit name in Contains wraps, whole, so the cost column leaves room for Tier 5", () => {
    show("grid", { averageCost: "2.00" });
    const contains = within(screen.getByTestId(T.row("box"))).getAllByRole("cell")[0];
    expect(contains).toHaveTextContent(`2 ${LONG}s`);
    expect(contains.children).toHaveLength(2);
    for (const l of contains.children) expect(l).toHaveClass("2xl:whitespace-normal");
  });

  // W-3923 read 2: a column more cut off Tier 5 at 768 and 1280, so below 2xl the cost stands under the unit name.
  it("a column only from 2xl; narrower, and always in the price window, it stands under the unit name", () => {
    show("grid", { averageCost: "2.00" });
    const column = "hidden 2xl:table-cell";
    const line = (ref: string) => within(screen.getByTestId(T.row(ref))).getByText(/^Avg cost/);
    expect(screen.getByRole("columnheader", { name: "Avg cost" })).toHaveClass(column);
    expect(within(screen.getByTestId(T.row("box"))).getAllByRole("cell")[1]).toHaveClass(column);
    expect(line("box")).toHaveTextContent("Avg cost $20.00");
    expect(line("box")).toHaveClass("2xl:hidden");
    cleanup();
    render(
      <ProductPricesGrid
        product={{ ...base, averageCost: "2.00" }}
        layout="table"
        density="compact"
      />,
    );
    expect(screen.queryByRole("columnheader", { name: "Avg cost" })).toBeNull();
    expect(line("display")).toHaveTextContent("Avg cost $10.00");
    expect(line("display")).not.toHaveClass("2xl:hidden");
  });

  it("in edit mode the cost is plain text and only the prices are boxes", () => {
    const edit = {
      editing: true,
      text: (_r: string, _t: number, original: string) => original,
      changed: () => false,
      problem: () => null,
      rows: null,
      focus: null,
    } as unknown as GridEditApi;
    render(<ProductPricesGrid product={{ ...base, averageCost: "2.00" }} edit={edit} />);
    const costs = screen.getAllByText(/\$20\.00/);
    expect(costs).toHaveLength(3); // column, line under the name, phone card
    for (const c of costs) expect(within(c).queryByRole("textbox")).toBeNull();
    const boxes = screen.getAllByRole("textbox");
    expect(boxes).toHaveLength(30); // 3 units x 5 prices, in the table and on the phone cards
    for (const b of boxes) expect(b).toHaveAccessibleName(/ price$/);
  });

  it("a product with one unit", () => {
    mockRows = [piece];
    show("grid", { averageCost: "2.00", unitsPerBox: null });
    expect(screen.getAllByText("$2.00")).toHaveLength(2); // table and phone card
  });

  it("no column for a family", () => {
    show("grid", { averageCost: null, kind: "FAMILY" });
    expect(screen.queryByText("Avg cost")).toBeNull();
  });
});

describe("units card", () => {
  it("on the pack row and on every unit, also one without a price", () => {
    show("card", { averageCost: "2.00" });
    expect(screen.getByTestId("pack-row")).toHaveTextContent("Avg cost $20.00Price $31.00");
    const [first, second] = screen.getAllByTestId("unit-row");
    expect(first).toHaveTextContent("Avg cost$10.00");
    expect(second).toHaveTextContent("Avg cost$2.00");
  });

  it("the cost is never sent back with a save", () => {
    show("card", { averageCost: "2.00" });
    fireEvent.change(screen.getByLabelText(`${LONG} name`), { target: { value: "Display" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockUpdate.mock.calls[0][0]).toEqual({
      id: "u-display",
      label: "Display",
      factorToBase: 5,
    });
  });
});

describe.each(["grid", "card"] as const)("%s", (view) => {
  it("rounds to the cent after the units, not before", () => {
    const c = show(view, { averageCost: "0.3333" });
    expect(c).toHaveTextContent("$3.33"); // not 10 x 0.33
    expect(c).toHaveTextContent("$1.67"); // not 5 x 0.33
  });

  it("no cost says so and never 0.00; a cost of 0 is $0.00", () => {
    const none = show(view, { averageCost: null });
    expect(none).toHaveTextContent("No cost set");
    expect(none).not.toHaveTextContent("$0.00");
    const zero = show(view, { averageCost: "0" });
    expect(zero).toHaveTextContent("$0.00");
    expect(zero).not.toHaveTextContent("No cost set");
  });

  it("nothing at all for a person who may not see costs", () => {
    for (const averageCost of ["2.00", null]) {
      const c = show(view, { averageCost }, { start: "hidden", mayShow: false });
      expect(c).not.toHaveTextContent(/cost|\$20\.00|\$10\.00/i);
    }
  });

  it("the page's eye hides and shows the figures", () => {
    const c = show(view, { averageCost: "2.00" }, { start: "hidden" });
    expect(c).toHaveTextContent("Cost hidden");
    expect(c.innerHTML).not.toContain("20.00");
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    expect(c).toHaveTextContent("$20.00");
  });
});
