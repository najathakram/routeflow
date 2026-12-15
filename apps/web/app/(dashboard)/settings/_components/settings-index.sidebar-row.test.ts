import { SETTINGS_REGISTRY } from "@routeflow/types";
import { buildIndex, listGroup, searchSettings } from "./settings-index";

/** W-1499 S2 (item 34 S2): Settings > Sidebar is an admin-only Business row, found by "menu", and the registry points at it. */
const opts = { fleet: true, counter: true };

describe("Settings index: the Sidebar row", () => {
  it("an admin sees Sidebar then Activity at the end of Business, opening ?tab=sidebar", () => {
    const rows = listGroup(buildIndex({ isAdmin: true, fleet: true }), "business", opts);
    expect(rows[rows.length - 2]).toMatchObject({
      id: "sidebar",
      label: "Sidebar",
      href: "/settings?tab=sidebar",
    });
  });

  it("an operator and a driver never get the row or the search hit", () => {
    for (const role of ["OPERATOR", "DRIVER"]) {
      const entries = buildIndex({ isAdmin: false, fleet: true, role });
      expect(entries.map((e) => e.id)).not.toContain("sidebar");
      expect(searchSettings("menu", entries).map((e) => e.id)).not.toContain("sidebar");
    }
  });

  it("searching 'menu' or 'pin' finds it for an admin", () => {
    const admin = buildIndex({ isAdmin: true, fleet: true });
    expect(searchSettings("menu", admin)[0]?.id).toBe("sidebar");
    expect(searchSettings("pin", admin).map((e) => e.id)).toContain("sidebar");
  });

  it("the settings.navLayout registry row names the Sidebar screen", () => {
    expect(SETTINGS_REGISTRY.find((r) => r.key === "settings.navLayout")).toMatchObject({
      screen: "/settings?tab=sidebar",
      adminOnly: true,
    });
  });
});
