/**
 * B149 / B186 (SA-1418, PR-1): withLiveRegulatedFlags is the one place every run read (the driver
 * run list and detail, the office run page) gets an OPEN stop's age/ID requirement, and the pins
 * below keep the gate and the reads on the same function. A fake db stands in for the tenant
 * client; the real-schema query is covered by regulated-live-stop.db.spec.ts.
 */
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { withLiveRegulatedFlags } from "./run-projections";

type Item = {
  id?: string;
  trackedCategoryId: string | null;
  product: { trackedCategoryId: string | null } | null;
  order: { routeRunStopId: string | null };
};

function fakeDb(cats: unknown[], items: Item[]) {
  const calls = { cat: 0, item: 0 };
  return {
    calls,
    db: {
      trackedCategory: {
        findMany: async () => {
          calls.cat += 1;
          return cats;
        },
      },
      orderItem: {
        findMany: async () => {
          calls.item += 1;
          return items;
        },
      },
    },
  };
}

const stop = (id: string, status: string, age = false, idc = false) => ({
  id,
  status,
  ageCheckRequired: age,
  identityCheckRequired: idc,
});

describe("withLiveRegulatedFlags (B149 / B186)", () => {
  it("REG-B186: open stops get the live pair, completed and skipped stops keep the stored pair", async () => {
    const { db, calls } = fakeDb(
      [
        { id: "cat-age", requiresAgeCheck: true, requiresIdCheck: false },
        { id: "cat-id", requiresAgeCheck: false, requiresIdCheck: true },
      ],
      [
        { trackedCategoryId: "cat-age", product: null, order: { routeRunStopId: "s-pending" } },
        { trackedCategoryId: "cat-id", product: null, order: { routeRunStopId: "s-progress" } },
        { trackedCategoryId: "cat-age", product: null, order: { routeRunStopId: "s-done" } },
      ],
    );
    const out = await withLiveRegulatedFlags(db, [
      stop("s-pending", "PENDING"),
      stop("s-progress", "IN_PROGRESS", true, false), // stale stored age flag, live answer is ID only
      stop("s-done", "COMPLETED", false, false),
      stop("s-skipped", "SKIPPED", true, true),
    ]);
    const by = Object.fromEntries(out.map((s) => [s.id, s]));
    expect(by["s-pending"]).toMatchObject({ ageCheckRequired: true, identityCheckRequired: false });
    expect(by["s-progress"]).toMatchObject({
      ageCheckRequired: false,
      identityCheckRequired: true,
    });
    expect(by["s-done"]).toMatchObject({ ageCheckRequired: false, identityCheckRequired: false });
    expect(by["s-skipped"]).toMatchObject({ ageCheckRequired: true, identityCheckRequired: true });
    // one category read and ONE item read for all open stops, however many
    expect(calls).toEqual({ cat: 1, item: 1 });
  });

  it("REG-B149: a tenant with no gated category costs one query for the whole page", async () => {
    const { db, calls } = fakeDb([], []);
    const stops = [stop("a", "PENDING"), stop("b", "PENDING"), stop("c", "IN_PROGRESS")];
    const out = await withLiveRegulatedFlags(db, stops);
    expect(out.every((s) => !s.ageCheckRequired && !s.identityCheckRequired)).toBe(true);
    expect(calls).toEqual({ cat: 1, item: 0 });
  });

  it("makes no query at all when no stop is open", async () => {
    const { db, calls } = fakeDb([], []);
    await withLiveRegulatedFlags(db, [stop("a", "COMPLETED"), stop("b", "SKIPPED")]);
    expect(calls).toEqual({ cat: 0, item: 0 });
  });
});

describe("B149 pins: one function answers for the gate and the reads", () => {
  const API_SRC = join(__dirname, "..");
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const n of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, n.name);
      if (n.isDirectory()) walk(p, out);
      else if (/\.ts$/.test(n.name) && !/\.(spec|test)\.ts$/.test(n.name)) out.push(p);
    }
    return out;
  };
  const files = walk(API_SRC).map((f) => ({ f, text: readFileSync(f, "utf8") }));

  it("REG-B186: nothing stamps the stop's requirement at dispatch any more", () => {
    const offenders = files.filter((x) => /applyStopRegulatedFlags/.test(x.text)).map((x) => x.f);
    expect(offenders).toEqual([]);
  });

  it("REG-B149: only regulated-delivery.ts reads the tracked-category flags to derive a requirement", () => {
    const offenders = files
      .filter((x) => /loadAgeIdCategorySets|deriveStopRegulatedRequirements/.test(x.text))
      .map((x) => x.f.replace(API_SRC, ""))
      .filter((f) => !/regulated-delivery\.ts$/.test(f));
    expect(offenders).toEqual([]);
  });

  it("REG-B149: the completion gate and the run reads both call stopRegulatedRequirements", () => {
    const callers = files
      .filter((x) => /stopRegulatedRequirements(One)?\(/.test(x.text))
      .map((x) => x.f.replace(API_SRC, "").split("\\").join("/"))
      .sort();
    expect(callers).toEqual([
      "/common/regulated-delivery.ts",
      "/routes/routes.service.ts",
      "/routes/run-projections.ts",
    ]);
  });

  it("REG-B149: no code writes the stop's requirement columns outside the completion patch", () => {
    const writers = files
      .filter((x) => /\b(ageCheckRequired|identityCheckRequired)\s*:/.test(x.text))
      .map((x) => x.f.replace(API_SRC, "").split("\\").join("/"))
      .sort();
    // run-projections.ts overlays the READ result; regulated-delivery.ts builds the completion patch;
    expect(writers).toEqual(["/common/regulated-delivery.ts", "/routes/run-projections.ts"]);
  });
});
