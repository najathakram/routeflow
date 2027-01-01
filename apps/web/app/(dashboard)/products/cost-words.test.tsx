import * as React from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createTestQueryClient } from "@/test-utils/render";
import { setViewportWidth } from "@/test-utils/viewport";
import { StockTable, type StockItem } from "../inventory/_components/StockTable";
import { ProductStockCostCard } from "./[id]/ProductStockCostCard";

/**
 * W-3821: the server withholds a cost as null, so "No cost set" is only said to a person who may see costs; anyone else
 * gets the dash. "Set cost" stays for everybody. The products list's own cells: `page.columns.test.tsx`.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => "/inventory",
}));
let mockRole = "";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: () => mockGet() } }));

const PEOPLE = {
  admin: ["TENANT_ADMIN", () => Promise.reject(new Error("not asked")), true],
  "staff with pricing": [
    "OPERATOR",
    () => Promise.resolve({ data: { groups: ["PRICING"] } }),
    true,
  ],
  "staff without pricing": [
    "OPERATOR",
    () => Promise.resolve({ data: { groups: ["CATALOG"] } }),
    false,
  ],
  "rights still loading": ["OPERATOR", () => new Promise(() => {}), false],
  "rights not read": ["OPERATOR", () => Promise.reject(new Error("down")), false],
} as const;
const COSTS = { none: null, zero: 0, set: 2.5 } as const;
const PRODUCTS = {
  single: {},
  box: { unitsPerBox: 12 },
  "parent with variants": { variants: [{ id: "v1" }], hasVariants: true },
  variant: { parentProductId: "p0" },
  "turned off": { isActive: false },
} as const;
const PLACES = ["product page card", "inventory table", "inventory cards"] as const;

const rows = Object.keys(PEOPLE).flatMap((person) =>
  Object.keys(COSTS).flatMap((cost) =>
    Object.keys(PRODUCTS).flatMap((kind) => PLACES.map((place) => [person, cost, kind, place])),
  ),
) as [keyof typeof PEOPLE, keyof typeof COSTS, keyof typeof PRODUCTS, (typeof PLACES)[number]][];

it.each(rows)("%s · cost %s · %s · %s", async (person, cost, kind, place) => {
  const [role, answer, maySee] = PEOPLE[person];
  mockRole = role;
  mockGet.mockReset().mockImplementation(answer);
  setViewportWidth(place === "inventory cards" ? 390 : 1440);
  const onSetCost = jest.fn();
  const product = {
    id: "p1",
    name: "Acme Cola",
    unit: "case",
    currentStock: 24,
    averageCost: COSTS[cost],
    totalValue: cost === "none" ? null : 60,
    isActive: true,
    ...PRODUCTS[kind],
  };
  const { container } = render(
    <QueryClientProvider client={createTestQueryClient()}>
      {place === "product page card" ? (
        <ProductStockCostCard
          product={product}
          stockStatus="IN_STOCK"
          currentStock={24}
          onSetCost={onSetCost}
        />
      ) : (
        <StockTable
          stockItems={[product as unknown as StockItem]}
          stockSearch=""
          missingCostOnly={false}
          sectionFilter=""
          showInactive
          sectionNameById={new Map()}
          setAdjustPreselectId={jest.fn()}
          setShowAdjustModal={jest.fn()}
          onSetCost={onSetCost}
          variantInfoById={new Map()}
          onAssignToVariants={jest.fn()}
        />
      )}
    </QueryClientProvider>,
  );
  await act(() => new Promise((r) => setTimeout(r, 10))); // the rights read answers, or fails

  const none = cost === "none";
  expect(screen.queryAllByText("No cost set")).toHaveLength(none && maySee ? 1 : 0);
  expect(screen.queryAllByText("Cost hidden")).toHaveLength(none && !maySee ? 1 : 0);
  if (none) expect(container).not.toHaveTextContent("$0.00");
  else expect(container).toHaveTextContent(cost === "zero" ? "$0.00" : "$2.50");

  // Nobody loses a save: "Set cost" is there for everyone (on a card with a cost it is in the More actions menu).
  const button = screen.queryByRole("button", { name: "Set cost" });
  if (place === "inventory cards" && !none) return expect(button).toBeNull();
  fireEvent.click(button!);
  expect(onSetCost).toHaveBeenCalledTimes(1);
});
