import {
  DASHBOARD_TILE_SOURCES,
  endpointAccess,
  parsePinnedAccess,
  tileMayUse,
  type SurfacePrincipal,
} from "@routeflow/types";
import { PERMISSION_MAP } from "../auth/permissions/permission-map.pinned";

/**
 * W-1497 PR2: the dashboard's tile table names the endpoint each tile reads and that endpoint's permission. The table
 * is a value in packages/types (web cannot import the api's pinned map); this spec is what keeps it honest (L-072).
 */
describe("DASHBOARD_TILE_SOURCES agree with the pinned PERMISSION_MAP", () => {
  it("every row's endpoint exists and its access word equals the pinned word", () => {
    const rows = Object.entries(DASHBOARD_TILE_SOURCES).map(([tile, s]) => ({
      tile,
      endpoint: s.endpoint,
      access: s.access,
      pinned: PERMISSION_MAP[s.endpoint],
    }));
    expect(rows.length).toBeGreaterThanOrEqual(8);
    // Compare as sets of groups ("A|B" order is not meaningful), word-for-word otherwise.
    const norm = (w: string | undefined) => (w ?? "MISSING").split("|").sort().join("|");
    expect(rows.map((r) => ({ tile: r.tile, access: norm(r.access) }))).toEqual(
      rows.map((r) => ({ tile: r.tile, access: norm(r.pinned) })),
    );
  });

  it("every table access word parses to a known access (never closed by a typo)", () => {
    for (const s of Object.values(DASHBOARD_TILE_SOURCES)) {
      expect(parsePinnedAccess(s.access).kind).not.toBe("UNKNOWN");
    }
  });
});

describe("W-1497 B1 order, dispatch and driver widgets", () => {
  const READS = {
    pipeline: ["OrdersController.findAll", "ORDERS"],
    "urgent-orders": ["OrdersController.findAll", "ORDERS"],
    "recent-orders": ["OrdersController.findAll", "ORDERS"],
    "route-runs": ["RouteRunsController.findAll", "DISPATCH"],
    "driver-status": ["DriversController.findAll", "BASE"],
  } as const;
  it.each(Object.entries(READS))(
    "%s reads %s with the pinned access",
    (tile, [endpoint, access]) => {
      const row = (DASHBOARD_TILE_SOURCES as Record<string, { endpoint: string; access: string }>)[
        tile
      ];
      expect({
        endpoint: row?.endpoint,
        access: row?.access,
        pinned: PERMISSION_MAP[endpoint],
      }).toEqual({
        endpoint,
        access,
        pinned: access,
      });
    },
  );
  it("ORDERS denied closes the order tiles; DISPATCH denied closes route runs only", () => {
    const op = (...denied: string[]): SurfacePrincipal => ({
      role: "OPERATOR",
      deniedGroups: denied,
    });
    expect(tileMayUse(op("ORDERS"), "pipeline")).toBe(false);
    expect(tileMayUse(op("ORDERS"), "urgent-orders")).toBe(false);
    expect(tileMayUse(op("DISPATCH"), "route-runs")).toBe(false);
    expect(tileMayUse(op("DISPATCH"), "driver-status")).toBe(true);
  });
});

describe("tileMayUse", () => {
  const op = (...denied: string[]): SurfacePrincipal => ({
    role: "OPERATOR",
    deniedGroups: denied,
  });

  it("low stock is BASE: a CATALOG-denied operator still sees it", () => {
    expect(tileMayUse(op("CATALOG"), "low-stock")).toBe(true);
  });
  it("overdue invoices follow FINANCE; AR aging needs FINANCE or REPORTS", () => {
    expect(tileMayUse(op("FINANCE"), "overdue-invoices")).toBe(false);
    expect(tileMayUse(op("FINANCE"), "ar-aging")).toBe(true);
    expect(tileMayUse(op("FINANCE", "REPORTS"), "ar-aging")).toBe(false);
  });
  it("loading groups close a gated tile; an ungated id is open", () => {
    expect(tileMayUse({ role: "OPERATOR", deniedGroups: undefined }, "ar-aging")).toBe(false);
    expect(tileMayUse({ role: "OPERATOR", deniedGroups: undefined }, "stat-cards")).toBe(true);
  });
  it("tenant and super admins see every gated tile; a customer sees none", () => {
    for (const role of ["TENANT_ADMIN", "SUPER_ADMIN"]) {
      for (const id of Object.keys(DASHBOARD_TILE_SOURCES)) {
        expect(tileMayUse({ role, deniedGroups: ["FINANCE", "REPORTS"] }, id)).toBe(true);
      }
    }
    expect(tileMayUse({ role: "CUSTOMER", deniedGroups: [] }, "low-stock")).toBe(false);
  });
  it("endpointAccess: an UNGUARDED or compound word is closed", () => {
    expect(endpointAccess(op(), "UNGUARDED")).toBe(false);
    expect(endpointAccess({ role: "SUPER_ADMIN", deniedGroups: [] }, "UNGUARDED")).toBe(false);
  });
});
