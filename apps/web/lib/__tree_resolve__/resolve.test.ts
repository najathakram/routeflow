import * as pricing from "@routeflow/pricing";
import * as types from "@routeflow/types";
it("resolves @routeflow/* from this tree's own packages", () => {
  const p = require.resolve("@routeflow/pricing");
  const t = require.resolve("@routeflow/types");
  console.log("RESOLVED", p, t);
  expect(p.startsWith(process.cwd().replace(/apps\/web$/, "packages/pricing"))).toBe(true);
  expect(t.startsWith(process.cwd().replace(/apps\/web$/, "packages/types"))).toBe(true);
  expect(typeof pricing.roundMoney).toBe("function");
  expect(types).toBeDefined();
});
