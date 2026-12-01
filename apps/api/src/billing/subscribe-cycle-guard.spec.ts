/**
 * B1400 round 1 (R-528 MEDIUM 1): one interval <-> cycle mapping. A checkout's interval ("month" | "year") and a
 * subscription's cycle (Prisma BillingCycle) are converted only here, so a writer can never stamp a cycle that
 * disagrees with its interval. Every interval and every cycle round-trips; an unknown interval has no cycle.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BillingCycle } from "@prisma/client";
import { billingIntervalOf, cycleOfInterval, intervalOfCycle } from "./subscribe-cycle-guard";

const INTERVALS = ["month", "year"] as const;
const CYCLES = Object.values(BillingCycle);

describe("B1400: the one interval <-> cycle mapping", () => {
  it("year is ANNUAL and month is MONTHLY [a swapped or missing row says MONTHLY / undefined for year]", () => {
    expect(cycleOfInterval("year")).toBe("ANNUAL");
    expect(cycleOfInterval("month")).toBe("MONTHLY");
    expect(intervalOfCycle("ANNUAL")).toBe("year");
    expect(intervalOfCycle("MONTHLY")).toBe("month");
  });

  it.each(INTERVALS)("interval %s round-trips through its cycle", (interval) => {
    expect(intervalOfCycle(cycleOfInterval(interval))).toBe(interval);
  });

  it.each(CYCLES)("cycle %s round-trips through its interval", (cycle) => {
    expect(cycleOfInterval(intervalOfCycle(cycle))).toBe(cycle);
  });

  it.each([undefined, null, "", "YEAR", "Month", "week", "annual", "ANNUAL"])(
    "an unknown interval %p has no cycle (one answer: undefined, never a guess)",
    (value) => {
      expect(cycleOfInterval(value as string | null | undefined)).toBeUndefined();
    },
  );

  it("billingIntervalOf reads the stamped interval first, else the cycle through the same mapping", () => {
    expect(billingIntervalOf({ billingInterval: "year", cycle: "MONTHLY" })).toBe("year");
    expect(billingIntervalOf({ cycle: "ANNUAL" })).toBe("year");
    expect(billingIntervalOf({ cycle: "MONTHLY" })).toBe("month");
    expect(billingIntervalOf({})).toBe("month");
  });

  // Class, not instance: no api source converts an interval to a cycle (or back) by hand.
  it("no api source outside subscribe-cycle-guard.ts maps an interval to a cycle with its own ternary", () => {
    const root = join(__dirname, "..");
    const HAND_MAP = /["'](?:year|month)["']\s*\?\s*["'](?:ANNUAL|MONTHLY)["']/;
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.ts$/.test(e.name) &&
          !/\.spec\.ts$/.test(e.name) &&
          e.name !== "subscribe-cycle-guard.ts"
        ) {
          readFileSync(p, "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (HAND_MAP.test(line)) hits.push(`${p.slice(root.length + 1)}:${i + 1}`);
            });
        }
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
