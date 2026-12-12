import { buildRows, filterRows } from "./feature-rows";
import { eff, reg, SNAPSHOT } from "./setup.fixtures";

const rows = buildRows(SNAPSHOT);
const row = (key: string) => rows.find((r) => r.key === key)!;

describe("feature rows (W-1954 A2b)", () => {
  it("shows only boolean, non-internal, non-release features, grouped by the registry category", () => {
    expect(rows.map((r) => r.key).sort()).toEqual(
      ["buyer_portal", "commissions", "forecasting", "recurring_invoices", "routes"].sort(),
    );
    expect(row("recurring_invoices").group).toBe("Getting paid");
    expect(row("routes").group).toBe("Handing over");
    expect(row("buyer_portal").group).toBe("Selling");
  });

  it.each([
    ["routes", "On · needs setup: add a driver"],
    ["buyer_portal", /^On · free until Dec 15, 2026$/],
    ["commissions", "Off · turned off for this business"],
    ["recurring_invoices", "Off · part of Scale"],
    ["forecasting", "On · extra, charged"],
  ])("status of %s says the state, then the reason", (key, status) => {
    if (typeof status === "string") expect(row(key).status).toBe(status);
    else expect(row(key).status).toMatch(status);
  });

  it("an off row with an extra as its normal route prints the server's price; with none it prints Off", () => {
    const withExtra = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) =>
        r.key === "recurring_invoices"
          ? {
              ...r,
              includedIn: [
                { kind: "extra" as const, key: "ri", name: "RI", monthlyPrice: "19.00" },
              ],
            }
          : r,
      ),
    });
    expect(withExtra.find((r) => r.key === "recurring_invoices")!.status).toBe(
      "Off · $19.00 a month",
    );
    const none = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) =>
        r.key === "recurring_invoices" ? { ...r, includedIn: [] } : r,
      ),
    });
    expect(none.find((r) => r.key === "recurring_invoices")!.status).toBe("Off");
  });

  it("the reason an exception was made rides on the row", () => {
    expect(row("buyer_portal").note).toBe("“Free trial before moving to Growth”");
  });

  it("an exception that ended is listed with how it ended, never the word cleared", () => {
    const ended = row("recurring_invoices");
    expect(ended.note).toBe("Was free until Dec 1, 2026, now ended · “Holiday test”");
    const cleared = buildRows({
      ...SNAPSHOT,
      recentlyEnded: [{ ...SNAPSHOT.recentlyEnded[0], how: "cleared" }],
    }).find((r) => r.key === "recurring_invoices")!;
    expect(cleared.note).toBe("Was free, ended early on Dec 1, 2026 · “Holiday test”");
    expect(`${ended.note} ${cleared.note}`).not.toMatch(/cleared/i);
  });

  it("one control type per row: a switch, or a link for a charged extra, or nothing with its reason", () => {
    expect(row("buyer_portal").control).toBe("switch");
    expect(row("forecasting").control).toBe("link");
    const locked = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) => (r.key === "routes" ? { ...r, actions: [] } : r)),
    }).find((r) => r.key === "routes")!;
    expect(locked.control).toBe("none");
  });

  it("a free extra is read-only like a charged one: a link to Plan and price, no switch", () => {
    const free = buildRows({
      ...SNAPSHOT,
      effective: SNAPSHOT.effective.map((r) =>
        r.key === "forecasting" ? { ...r, billing: { charged: false } } : r,
      ),
    }).find((r) => r.key === "forecasting")!;
    expect(free.control).toBe("link");
    expect(free.isException).toBe(true);
  });

  it("Exceptions lists current exceptions and, apart, the ones that ended; counts match the strip", () => {
    const f = filterRows(rows, "exceptions");
    expect(f.current.map((r) => r.key).sort()).toEqual(["buyer_portal", "commissions"]);
    expect(f.ended.map((r) => r.key)).toEqual(["recurring_invoices"]);
    expect(filterRows(rows, "on").current.map((r) => r.key)).toHaveLength(3);
    expect(filterRows(rows, "off").current.map((r) => r.key)).toHaveLength(2);
  });
});

// B1132 (bundled): after a business profile is applied, the "Where orders go" row says the mode that was applied,
// from the stored mode, not "Off" and not the plan default.
describe("a setting row after a profile is applied (B1132)", () => {
  const MODES = [
    { key: "unset", label: "Not configured (today's behavior)", lifecycle: "ga" },
    { key: "delivery", label: "Own delivery", lifecycle: "ga" },
    { key: "ship", label: "Ship by carrier", lifecycle: "ga" },
  ];
  const snap = (mode: {
    value: string;
    effective: string;
    source: "TENANT" | "REGISTRY_DEFAULT";
  }) => ({
    ...SNAPSHOT,
    registry: [
      ...SNAPSHOT.registry,
      reg("fulfilment_model", "Where orders go", {
        config: { fallbackMode: "unset", modes: MODES },
        grant: { override: false, plan: false, mode: true },
      } as never),
    ],
    effective: [
      ...SNAPSHOT.effective,
      eff("fulfilment_model", {
        served: false,
        state: "off",
        why: "none",
        actions: [],
        mode: { ...mode, allowed: ["delivery", "ship"], blocked: [] },
      }),
    ],
  });
  const find = (s: ReturnType<typeof snap>) =>
    buildRows(s).find((r) => r.key === "fulfilment_model")!;

  it("says the applied mode and where it came from; no switch", () => {
    const r = find(snap({ value: "ship", effective: "ship", source: "TENANT" }));
    expect(r.status).toBe("Ship by carrier · Set for this business");
    expect(r.control).toBe("none");
  });

  it("a mode nobody set says so, in the registry's own words", () => {
    const r = find(snap({ value: "unset", effective: "unset", source: "REGISTRY_DEFAULT" }));
    expect(r.status).toBe("Not set: works as today");
  });
});

// F06: a feature that works only once a setting is chosen says so on its own row; one that needs nothing says that.
describe("what else a feature needs, said on its row (W-1954 A2c, F06)", () => {
  const MODES = [
    { key: "unset", label: "Not configured (today's behavior)", lifecycle: "ga" },
    { key: "scheduled", label: "Scheduled", lifecycle: "ga", requires: ["routes"] },
  ];
  const snap = (needsSetup: boolean, routesState: "on" | "needs_setup" = "on") => ({
    ...SNAPSHOT,
    registry: [
      ...SNAPSHOT.registry,
      reg("routes_dispatch", "How routes run", {
        config: { fallbackMode: "unset", modes: MODES },
        grant: { override: false, plan: false, mode: true },
      } as never),
    ],
    effective: [
      ...SNAPSHOT.effective.map((f) => (f.key === "routes" ? { ...f, state: routesState } : f)),
      eff("routes_dispatch", {
        served: true,
        state: needsSetup ? "needs_setup" : "on",
        why: "none",
        actions: [],
        mode: {
          value: needsSetup ? "unset" : "scheduled",
          effective: needsSetup ? "unset" : "scheduled",
          source: needsSetup ? "REGISTRY_DEFAULT" : "TENANT",
          allowed: ["scheduled"],
          blocked: [],
        },
      }),
    ],
  });
  const routes = (s: ReturnType<typeof snap>) => buildRows(s).find((r) => r.key === "routes")!;

  it("an on feature whose setting is not set says it uses today's behaviour, and points at the setting", () => {
    expect(routes(snap(true)).follow).toEqual({
      text: "Uses today's behaviour until How routes run is set",
      goTo: "routes_dispatch",
    });
  });

  it("once the setting is set, the feature says it is ready", () => {
    expect(routes(snap(false)).follow).toEqual({
      text: "Ready, nothing else to set",
      goTo: null,
    });
  });

  it("a feature that itself still needs setup says nothing: no Ready beside its own needs-setup status", () => {
    const row = routes(snap(false, "needs_setup"));
    expect(row.status).toMatch(/needs setup/);
    expect(row.follow).toBeNull();
    expect(routes(snap(true, "needs_setup")).follow).toBeNull();
  });

  it("a setting row itself, an off feature and an unrelated plain feature say nothing", () => {
    const s = snap(false);
    expect(buildRows(s).find((r) => r.key === "routes_dispatch")?.follow ?? null).toBeNull();
    expect(row("commissions").follow).toBeNull();
    expect(row("forecasting").follow).toBeNull();
  });
});

// Round 4: the real wire has no `state` on every read, so the unset mode itself (source REGISTRY_DEFAULT, value
// "unset") is what says a setting still needs choosing.
describe("follow line from the unset mode itself (W-1954 A2c, round 4)", () => {
  const unsetMode = {
    value: "unset",
    effective: "unset",
    source: "REGISTRY_DEFAULT" as const,
    allowed: ["scheduled"],
    blocked: [],
  };
  const cfg = (modes: { key: string; label: string; requires?: string[] }[]) =>
    ({
      fallbackMode: "unset",
      modes: modes.map((m) => ({ ...m, lifecycle: "ga" })),
    }) as never;
  const snap = () => ({
    ...SNAPSHOT,
    registry: [
      ...SNAPSHOT.registry,
      reg("recurring_routes", "Recurring routes"),
      reg("routes_dispatch", "How routes run", {
        config: cfg([
          { key: "unset", label: "Not configured (today's behavior)" },
          { key: "scheduled", label: "Scheduled", requires: ["recurring_routes"] },
        ]),
        grant: { override: false, plan: false, mode: true },
      } as never),
      reg("returns_entry", "Returns at order entry", {
        config: cfg([
          { key: "unset", label: "Not configured (today's behavior)" },
          { key: "standard", label: "Standard" },
        ]),
        grant: { override: false, plan: false, mode: true },
      } as never),
    ],
    effective: [
      ...SNAPSHOT.effective,
      eff("recurring_routes", { serving: true, served: true, source: "OVERRIDE_GRANT" }),
      eff("routes_dispatch", { serving: true, served: true, mode: unsetMode }),
      eff("returns_entry", { serving: true, served: true, mode: unsetMode }),
    ],
  });
  const find = (key: string) => buildRows(snap()).find((r) => r.key === key)!;

  it("Recurring routes points at How routes run while that is unset, never Ready", () => {
    expect(find("recurring_routes").follow).toEqual({
      text: "Uses today's behaviour until How routes run is set",
      goTo: "routes_dispatch",
    });
  });

  it("a setting that is on with its own choice unset says so on its own row, with Set it to itself", () => {
    expect(find("returns_entry").follow).toEqual({
      text: "Uses today's behaviour until Returns at order entry is set",
      goTo: "returns_entry",
    });
    expect(find("returns_entry").status).toBe("Not set: works as today");
  });

  it("a gated setting that is off and unset has no follow line, and nothing points at it", () => {
    const s = snap();
    const gated = {
      ...s,
      registry: s.registry.map((r) =>
        r.key === "returns_entry" || r.key === "routes_dispatch"
          ? { ...r, gate: { via: "RequirePlanFlag", state: "enforced" } }
          : r,
      ),
      effective: s.effective.map((f) =>
        f.key === "returns_entry" || f.key === "routes_dispatch"
          ? { ...f, serving: false, served: false }
          : f,
      ),
    };
    const rows = buildRows(gated as never);
    expect(rows.find((r) => r.key === "returns_entry")!.follow).toBeNull();
    expect(rows.find((r) => r.key === "recurring_routes")!.follow).toEqual({
      text: "Ready, nothing else to set",
      goTo: null,
    });
  });
});
