import * as fs from "fs";
import * as path from "path";
import { OperatorPermissionGroup as PrismaGroup } from "@prisma/client";
import {
  GROUP_INTRODUCED,
  OPERATOR_PERMISSION_GROUP_VALUES,
  PERMISSION_GROUPS,
  PERMISSION_ROUTE_MAP,
  allPermissionGroups,
  permissionForPath,
} from "@routeflow/types";
import {
  OPERATOR_DEFAULT_DENIED_GROUPS,
  OPERATOR_GRANT_REQUIRED_GROUPS,
} from "../auth/permissions/operator-default-denied";

/**
 * The shared per-operator feature-group contract (`packages/types/api/permissions.ts`): the switch
 * list, the "introduced" map and the route map are all derived from, or pinned to, the one enum.
 */

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const DASHBOARD = path.join(REPO_ROOT, "apps", "web", "app", "(dashboard)");

describe("PERMISSION_GROUPS", () => {
  it("covers every enum value exactly once, in enum order, numbered 1..n", () => {
    expect(PERMISSION_GROUPS.map((g) => g.key)).toEqual([...OPERATOR_PERMISSION_GROUP_VALUES]);
    expect(PERMISSION_GROUPS.map((g) => g.order)).toEqual(
      OPERATOR_PERMISSION_GROUP_VALUES.map((_, i) => i + 1),
    );
  });

  it("follows the Prisma enum order, so the API and the switches list the groups the same way", () => {
    expect([...OPERATOR_PERMISSION_GROUP_VALUES]).toEqual(Object.values(PrismaGroup));
  });

  it("has a distinct label and a one-line description for every group", () => {
    const labels = PERMISSION_GROUPS.map((g) => g.label);
    expect(new Set(labels).size).toBe(labels.length);
    for (const g of PERMISSION_GROUPS) {
      expect(g.label.trim().length).toBeGreaterThan(0);
      expect(g.description.trim().length).toBeGreaterThan(10);
      expect(g.description).not.toContain("\n");
    }
  });

  it("allPermissionGroups() is every group in order and a fresh array each call", () => {
    const a = allPermissionGroups();
    expect(a).toEqual([...OPERATOR_PERMISSION_GROUP_VALUES]);
    a.pop();
    expect(allPermissionGroups()).toHaveLength(OPERATOR_PERMISSION_GROUP_VALUES.length);
  });
});

describe("GROUP_INTRODUCED", () => {
  it("has an entry for every enum value and for nothing else", () => {
    expect(Object.keys(GROUP_INTRODUCED).sort()).toEqual(
      [...OPERATOR_PERMISSION_GROUP_VALUES].sort(),
    );
  });

  it("each entry names a month and a known restrictedDefault", () => {
    for (const key of OPERATOR_PERMISSION_GROUP_VALUES) {
      expect(GROUP_INTRODUCED[key].addedIn).toMatch(/^\d{4}-\d{2}$/);
      expect(["OFF", "ON"]).toContain(GROUP_INTRODUCED[key].restrictedDefault);
    }
  });

  it("the nine baseline groups are all ON for restricted operators", () => {
    for (const key of OPERATOR_PERMISSION_GROUP_VALUES.filter(
      (k) => !["BAD_DEBT", "COUNTER", "PAYMENT_SPLIT", "ISSUED_EDIT"].includes(k),
    )) {
      expect(GROUP_INTRODUCED[key]).toEqual({
        addedIn: "2026-10",
        restrictedDefault: "ON",
        editable: true,
      });
    }
  });

  it("BAD_DEBT is the first group that ships OFF by default (SA-1050, owner 2026-10-20)", () => {
    expect(GROUP_INTRODUCED.BAD_DEBT).toEqual({
      addedIn: "2026-10",
      restrictedDefault: "OFF",
      editable: true,
    });
    expect(PERMISSION_GROUPS.find((g) => g.key === "BAD_DEBT")).toMatchObject({
      label: "Write off bad debts",
      order: 10,
    });
    // the OFF groups: BAD_DEBT and the money group PAYMENT_SPLIT (R-554); every other one stays default-on
    expect(
      OPERATOR_PERMISSION_GROUP_VALUES.filter(
        (k) => GROUP_INTRODUCED[k].restrictedDefault === "OFF",
      ),
    ).toEqual(["BAD_DEBT", "PAYMENT_SPLIT"]);
  });
});

describe("ISSUED_EDIT (W-2915, owner 12-23: on by default, an admin switches one person off)", () => {
  it("is labelled, drawn as a switch and ON for everyone, restricted operators too", () => {
    expect(PERMISSION_GROUPS.find((g) => g.key === "ISSUED_EDIT")).toMatchObject({
      label: "Change sent invoices",
      order: 13,
    });
    expect(GROUP_INTRODUCED.ISSUED_EDIT).toEqual({
      addedIn: "2026-12",
      restrictedDefault: "ON",
      editable: true,
    });
    expect(OPERATOR_DEFAULT_DENIED_GROUPS).not.toContain("ISSUED_EDIT");
    expect(OPERATOR_GRANT_REQUIRED_GROUPS).not.toContain("ISSUED_EDIT");
  });
});

describe("OPERATOR_DEFAULT_DENIED_GROUPS (SA-1050 A-5)", () => {
  it("is exactly the groups GROUP_INTRODUCED ships OFF, so a row entering OPERATOR starts without them", () => {
    const off = OPERATOR_PERMISSION_GROUP_VALUES.filter(
      (k) => GROUP_INTRODUCED[k].restrictedDefault === "OFF",
    );
    expect([...OPERATOR_DEFAULT_DENIED_GROUPS].sort()).toEqual([...off].sort());
  });
});

describe("PERMISSION_ROUTE_MAP + permissionForPath", () => {
  it("is non-empty and every entry is well formed (leading slash, no trailing slash, known groups or BASE/ADMIN)", () => {
    expect(PERMISSION_ROUTE_MAP.length).toBeGreaterThan(10);
    for (const entry of PERMISSION_ROUTE_MAP) {
      expect(entry.prefix).toMatch(/^\/[a-z-]+(\/[a-z-]+)*$/);
      // The entry is a union: a group gate (anyOf) or an explicit group-free level (access), never both or neither.
      expect("anyOf" in entry !== "access" in entry).toBe(true);
      if ("anyOf" in entry) {
        expect(entry.anyOf.length).toBeGreaterThan(0);
        for (const g of entry.anyOf) expect(OPERATOR_PERMISSION_GROUP_VALUES).toContain(g);
      } else {
        expect(["BASE", "ADMIN"]).toContain(entry.access);
      }
    }
    const prefixes = PERMISSION_ROUTE_MAP.map((e) => e.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it("every prefix is a real dashboard route directory", () => {
    expect(fs.existsSync(DASHBOARD)).toBe(true);
    for (const entry of PERMISSION_ROUTE_MAP) {
      const dir = path.join(DASHBOARD, ...entry.prefix.split("/").filter(Boolean));
      expect({ prefix: entry.prefix, exists: fs.existsSync(dir) }).toEqual({
        prefix: entry.prefix,
        exists: true,
      });
    }
  });

  it.each([
    ["/orders", ["ORDERS"]],
    ["/orders/123", ["ORDERS"]],
    ["/orders/counter-sale", ["COUNTER"]],
    ["/routes/abc/dispatch", ["DISPATCH"]],
    ["/drivers", ["DISPATCH"]],
    ["/customers/42", ["CUSTOMERS"]],
    ["/products/create", ["CATALOG"]],
    ["/inventory/stock-counts", ["CATALOG"]],
    ["/promotions", ["PRICING"]],
    ["/tobacco", ["REGULATED"]],
    ["/invoices/new", ["FINANCE"]],
    ["/vendor-bills/9", ["FINANCE"]],
    ["/analytics", ["REPORTS"]],
  ])("%s -> %j", (route, groups) => {
    expect(permissionForPath(route)).toEqual(groups);
  });

  it("the longest matching prefix wins (a deeper entry may widen or narrow its parent)", () => {
    expect(permissionForPath("/finance")).toEqual(["FINANCE"]);
    expect(permissionForPath("/finance/payments")).toEqual(["FINANCE"]);
    expect(permissionForPath("/finance/dashboard")).toEqual(["FINANCE", "REPORTS"]);
    expect(permissionForPath("/finance/reports/pl")).toEqual(["REPORTS"]);
    expect(permissionForPath("/settings/restrictions/rules")).toEqual(["REGULATED"]);
    expect(permissionForPath("/deliveries/new")).toEqual(["ORDERS", "DISPATCH"]);
  });

  it("matches whole path segments only", () => {
    expect(permissionForPath("/ordersx")).toBeNull();
    expect(permissionForPath("/orders-archive/1")).toBeNull();
    expect(permissionForPath("/finances")).toBeNull();
  });

  it("returns null for routes that are not tied to a group", () => {
    expect(permissionForPath("/")).toBeNull();
    expect(permissionForPath("/dashboard")).toBeNull();
    expect(permissionForPath("/settings")).toBeNull();
    expect(permissionForPath("/settings/billing")).toBeNull();
    expect(permissionForPath("/getting-started")).toBeNull();
  });

  it("ignores query string, hash and a trailing slash", () => {
    expect(permissionForPath("/orders?status=PENDING")).toEqual(["ORDERS"]);
    expect(permissionForPath("/orders/12#lines")).toEqual(["ORDERS"]);
    expect(permissionForPath("/orders/")).toEqual(["ORDERS"]);
  });

  it("returns a copy: mutating the result never changes the map", () => {
    const first = permissionForPath("/finance/dashboard");
    first?.push("PRICING");
    expect(permissionForPath("/finance/dashboard")).toEqual(["FINANCE", "REPORTS"]);
  });
});

describe("COUNTER group and the editable flag (W-1496 T3a, SA-1550 #5)", () => {
  it("COUNTER follows BAD_DEBT, labelled Counter, introduced 2026-12, ON, and editable (W-2229)", () => {
    expect(OPERATOR_PERMISSION_GROUP_VALUES.indexOf("COUNTER")).toBe(
      OPERATOR_PERMISSION_GROUP_VALUES.indexOf("BAD_DEBT") + 1,
    );
    expect(PERMISSION_GROUPS.find((g) => g.key === "COUNTER")).toMatchObject({
      label: "Counter",
      description: "Use the counter (point of sale) screens and take counter sales.",
      order: 11,
    });
    expect(GROUP_INTRODUCED.COUNTER).toEqual({
      addedIn: "2026-12",
      restrictedDefault: "ON",
      editable: true,
    });
    expect([...OPERATOR_DEFAULT_DENIED_GROUPS]).not.toContain("COUNTER");
  });

  it("every group has a boolean editable flag; only PAYMENT_SPLIT (until A3) is false", () => {
    for (const key of OPERATOR_PERMISSION_GROUP_VALUES) {
      expect(typeof GROUP_INTRODUCED[key].editable).toBe("boolean");
    }
    expect(OPERATOR_PERMISSION_GROUP_VALUES.filter((k) => !GROUP_INTRODUCED[k].editable)).toEqual([
      "PAYMENT_SPLIT",
    ]);
  });

  // A grant-required group (PAYMENT_SPLIT, R-559) is denied where it is checked, so the column defaults need not carry it:
  // the folder that adds an enum value cannot use it, and an existing row never would.
  it("a new StaffRole's deniedGroups default equals OPERATOR_DEFAULT_DENIED_GROUPS minus the grant-required groups (SA-1550 #7)", () => {
    const schema = fs.readFileSync(
      path.join(REPO_ROOT, "apps", "api", "prisma", "schema", "tenancy.prisma"),
      "utf8",
    );
    const model = schema.match(/model StaffRole \{[\s\S]*?\n\}/)?.[0] ?? "";
    const m = model.match(/deniedGroups\s+OperatorPermissionGroup\[\]\s+@default\(\[([^\]]*)\]\)/);
    expect(m).not.toBeNull();
    const fromSchema = m![1]
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    expect([...fromSchema].sort()).toEqual(
      OPERATOR_DEFAULT_DENIED_GROUPS.filter(
        (g) => !OPERATOR_GRANT_REQUIRED_GROUPS.includes(g),
      ).sort(),
    );
    // and the column default the User row carries is the same list
    expect(schema).toContain(
      "deniedPermissionGroups OperatorPermissionGroup[] @default([" + fromSchema.join(", ") + "])",
    );
  });

  // Every way an editor could list the groups: the registry rows, the helper, the enum values, or the registry's keys.
  const SWITCH_LIST_SOURCES =
    /\bPERMISSION_GROUPS\b|\ballPermissionGroups\b|\bOPERATOR_PERMISSION_GROUP_VALUES\b|Object\.keys\(\s*GROUP_INTRODUCED\s*\)/;
  // Files that read the list without drawing a switch, each with its reason.
  const SWITCH_SCAN_ALLOWLIST = new Map<string, string>([
    [
      "apps/web/lib/api/my-permissions.ts",
      "computes the signed-in operator's deny list (every group minus the held ones); it draws no switches",
    ],
  ]);

  it("no web or mobile source builds a switch list from the groups without reading the editable flag", () => {
    // The per-operator permission editors do not exist on this base (no client of PUT /users/:id/permissions); this pins the
    // class for the first one that does: any file that reads PERMISSION_GROUPS must also read `editable` from the registry.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", ".expo", "dist", "coverage"].includes(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name)) {
          const src = fs.readFileSync(full, "utf8");
          if (
            SWITCH_LIST_SOURCES.test(src) &&
            !/\.editable\b/.test(src) &&
            !SWITCH_SCAN_ALLOWLIST.has(path.relative(REPO_ROOT, full).replace(/\\/g, "/"))
          ) {
            offenders.push(path.relative(REPO_ROOT, full));
          }
        }
      }
    };
    walk(path.join(REPO_ROOT, "apps", "web"));
    walk(path.join(REPO_ROOT, "apps", "mobile"));
    expect(offenders).toEqual([]);
  });
});

describe("PAYMENT_SPLIT group (W-1469 H-4a, lead ruling 11-30 09:23Z)", () => {
  it("is labelled Split payments by hand, after COUNTER, numbered 12", () => {
    expect(OPERATOR_PERMISSION_GROUP_VALUES.indexOf("PAYMENT_SPLIT")).toBe(
      OPERATOR_PERMISSION_GROUP_VALUES.indexOf("COUNTER") + 1,
    );
    const row = PERMISSION_GROUPS.find((g) => g.key === "PAYMENT_SPLIT");
    expect(row).toMatchObject({ label: "Split payments by hand", order: 12 });
    expect(row!.description).not.toMatch(/hand splitting ships/); // B1362: the stale note is gone
    expect(row!.description).toBe("Split one payment across invoices by hand.");
  });

  it("ships OFF (default-denied, a new money group: R-554), introduced 2026-12, and is NOT editable until A3", () => {
    expect(GROUP_INTRODUCED.PAYMENT_SPLIT).toEqual({
      addedIn: "2026-12",
      restrictedDefault: "OFF",
      editable: false,
    });
    expect([...OPERATOR_DEFAULT_DENIED_GROUPS]).toContain("PAYMENT_SPLIT");
  });

  it("is left out of the switch list an editor draws and a write may change (the editable groups)", () => {
    const writable = PERMISSION_GROUPS.filter((g) => GROUP_INTRODUCED[g.key].editable).map(
      (g) => g.key,
    );
    expect(writable).not.toContain("PAYMENT_SPLIT");
    expect(writable).toHaveLength(OPERATOR_PERMISSION_GROUP_VALUES.length - 1);
  });
});

describe("Selling & orders description (W-2229)", () => {
  const orders = PERMISSION_GROUPS.find((g) => g.key === "ORDERS");

  it("is the owner's exact line", () => {
    expect(orders?.description).toBe(
      "Orders, returns, estimates and order templates. The counter till has its own switch, Counter.",
    );
  });

  it("G7: the first sentence names no counter or pickup", () => {
    const first = (orders?.description ?? "").split(". ")[0];
    expect(first).toBe("Orders, returns, estimates and order templates");
    expect(first).not.toMatch(/counter|pickup/i);
  });
});
