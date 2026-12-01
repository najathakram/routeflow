import { readFileSync } from "fs";
import { join } from "path";

// W-1478 / T12: RN screens aren't renderable in this jest lane (pure-logic only), so the wiring is
// source-pinned. Mobile New purchase order shows the same per-item stock text as web, through the
// shared formatter (@routeflow/pricing stockPositionLines) and the one endpoint
// GET /inventory/stock-position, never a local copy of either.
describe("New PO screen: stock line wiring (W-1478)", () => {
  const screen = readFileSync(
    join(__dirname, "..", "app/(operator)/purchase-orders/new.tsx"),
    "utf8",
  );
  const api = readFileSync(join(__dirname, "..", "lib/api/purchase-orders.ts"), "utf8");

  it("imports stockPositionLines from @routeflow/pricing and useStockPositions from the PO api", () => {
    expect(screen).toMatch(
      /import\s*\{[^}]*\bstockPositionLines\b[^}]*\}\s*from\s*"@routeflow\/pricing"/,
    );
    expect(screen).toMatch(
      /import\s*\{[^}]*\buseStockPositions\b[^}]*\}\s*from\s*"..\/..\/..\/lib\/api\/purchase-orders"/,
    );
  });

  it("builds each item's text from stockPositionLines(item, line.unitsPerBox, opts)", () => {
    expect(screen).toMatch(/stockPositionLines\([\s\S]*?,\s*item\.unitsPerBox\s*,/);
    expect(screen).toContain('" · "');
  });

  it("states the loading and error words", () => {
    expect(screen).toContain("Checking stock…");
    expect(screen).toContain("Stock unavailable");
  });

  it("the hook reads /inventory/stock-position with sorted unique ids", () => {
    expect(api).toMatch(/export function useStockPositions\(/);
    expect(api).toContain('"/inventory/stock-position"');
    expect(api).toMatch(/productIds:\s*ids\.join\(","\)/);
    expect(api).toMatch(/new Set\(/);
    expect(api).toMatch(/\.sort\(\)/);
    expect(api).toMatch(/StockPositionResponse/);
  });

  it("keeps the last figures while a new product loads, says at least on a full window, and offers Try again", () => {
    expect(api).toMatch(/placeholderData:\s*keepPreviousData/);
    expect(api).toMatch(/reservedComplete:\s*r\.data\.reservedComplete/);
    expect(screen).toMatch(/reservedComplete:\s*stockPositions\.data\?\.reservedComplete/);
    expect(screen).toContain("Try again");
    expect(screen).toMatch(/stockPositions\.refetch\(\)/);
  });

  it("a newly picked product with no figures yet says Checking stock while the read is in flight (isFetching, not isLoading)", () => {
    // keepPreviousData keeps isLoading false on a key change, so isLoading would leave the new line blank.
    expect(screen).toMatch(
      /stockPositions\.isFetching\s*\?\s*\(\s*<Text style=\{styles\.stockText\}>Checking stock…/,
    );
    expect(screen).not.toMatch(/stockPositions\.isLoading/);
  });

  it("receiving a PO refreshes the stock lines, as web does", () => {
    const receive = api.slice(api.indexOf("export function useReceivePO"));
    const body = receive.slice(0, receive.indexOf("\n}\n"));
    expect(body).toMatch(
      /invalidateQueries\(\{\s*queryKey:\s*\["inventory",\s*"stock-position"\]\s*\}\)/,
    );
  });
});
