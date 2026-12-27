import * as fs from "fs";
import * as path from "path";
import { allCostReads, costReadsIn } from "./permission-discovery";

/**
 * W-2234: every `@CostRead` in a controller is listed here and every listed handler carries it (both directions), so a
 * change to who sees cost is a two-place diff a reviewer sees. Static (TypeScript AST), no Nest bootstrap.
 */
const COST_READ_MAP: Readonly<Record<string, string>> = {
  "AnalyticsController.getMarginAlerts": "refuse",
  "AnalyticsController.getGrossMargin": "refuse",
  "AnalyticsController.getCostHistory": "refuse",
  "BookkeepingController.getPL": "refuse",
  "InventoryController.getValuation": "refuse",
  "TobaccoController.getOverview": "redactTobaccoOverview",
  "TobaccoController.getInventory": "redactTobaccoInventory",
  "TobaccoController.getPurchases": "redactTobaccoPurchases",
  "TobaccoController.getMonthly": "redactTobaccoMonthly",
  "TobaccoController.listReports": "redactTobaccoReports",
  "OrdersController.findOne": "redactOrderCost",
  "OrdersController.create": "redactOrderCost",
  "OrdersController.reopenOrder": "redactOrderCost",
  "CustomersController.getCustomerPrices": "redactCustomerPrices",
  "CustomerOrderSuggestionsController.getSuggestions": "redactOrderSuggestions",
  "VendorBillsController.lastBilledPrices": "redactLastPrices",
  "TobaccoController.generate": "refuse",
  "TobaccoController.downloadCsv": "refuse",
  "TobaccoController.downloadPdf": "refuse",
};

/**
 * Models whose every row is cost-bearing: a non-spec file that reads one must be listed with the reason it is safe.
 * (The product, movement and order reads are hand-wired and pinned by their own controller specs.)
 */
const COST_BEARING_MODELS = ["tobaccoReport"];
const READ_ALLOW_LIST: Readonly<Record<string, string>> = {
  "tobacco/tobacco-report.service.ts":
    "listReports reaches the response through TobaccoController.listReports (redacted); the rest is internal",
  "regulated/filed-periods.ts": "filed-period probes: dates and existence only, nothing returned",
  "system-config/financial-wipe-guard.ts": "existence check, id only",
};

const SRC = path.resolve(__dirname, "../..");
const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "testing" ? [] : walk(p);
    return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [p] : [];
  });
const filesReading = (model: string): string[] =>
  walk(SRC)
    .filter((f) =>
      new RegExp(`\\.${model}\\s*\\.(find|aggregate|groupBy)`).test(fs.readFileSync(f, "utf8")),
    )
    .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
    .sort();

describe("cost-read coverage (W-2234)", () => {
  it("every @CostRead is in COST_READ_MAP and every map entry carries that literal", () => {
    expect(allCostReads(SRC)).toEqual(COST_READ_MAP);
  });

  it("discovers the treatment forms (a spec that finds nothing must fail, L-377)", () => {
    const src = `class C { @CostRead("refuse") a() {} @CostRead({ anyOf: ["PRICING", "REPORTS"] }) b() {} @CostRead(redactX) c() {} d() {} }`;
    expect(costReadsIn("c.controller.ts", src)).toEqual({
      "C.a": "refuse",
      "C.b": "anyOf:PRICING|REPORTS",
      "C.c": "redactX",
    });
    expect(Object.keys(allCostReads(SRC)).length).toBeGreaterThan(5);
  });

  it("a file reading a cost-bearing model is on the allow-list, and the list has no stale entry", () => {
    const found = COST_BEARING_MODELS.flatMap(filesReading);
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found).toEqual(Object.keys(READ_ALLOW_LIST).sort());
  });

  it("the one CostReadInterceptor is registered as a global interceptor in AppModule", () => {
    const app = fs.readFileSync(path.join(SRC, "app.module.ts"), "utf8");
    expect(app).toMatch(/provide:\s*APP_INTERCEPTOR\s*,\s*useClass:\s*CostReadInterceptor/);
  });

  it("the tobacco report list is reached only through a redacted handler", () => {
    expect(READ_ALLOW_LIST["tobacco/tobacco-report.service.ts"]).toContain("listReports");
    expect(COST_READ_MAP["TobaccoController.listReports"]).toBe("redactTobaccoReports");
  });
});
