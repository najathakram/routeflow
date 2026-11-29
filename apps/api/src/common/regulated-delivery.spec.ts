import { readFileSync } from "fs";
import { join } from "path";
import { BadRequestException } from "@nestjs/common";
import {
  assertRegulatedDeliverySatisfied,
  stopRegulatedRequirements,
  stopRegulatedRequirementsOne,
  type RegulatedDeliveryDb,
  type StopRegulatedRequirements,
} from "./regulated-delivery";

function reasonOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof BadRequestException) {
      const res = err.getResponse() as { reason?: string; code?: string };
      expect(res.code).toBe("REGULATED_POD_REQUIRED");
      return res.reason ?? "";
    }
    throw err;
  }
  throw new Error("expected assertRegulatedDeliverySatisfied to throw");
}

const NONE: StopRegulatedRequirements = { requiresAge: false, requiresId: false };
const AGE: StopRegulatedRequirements = { requiresAge: true, requiresId: false };
const ID: StopRegulatedRequirements = { requiresAge: false, requiresId: true };
const BOTH: StopRegulatedRequirements = { requiresAge: true, requiresId: true };

describe("assertRegulatedDeliverySatisfied", () => {
  it("never throws for a non-regulated stop and normalises capture", () => {
    const patch = assertRegulatedDeliverySatisfied({
      requirements: NONE,
      capture: { safeDropEnabled: true, ageVerified: false },
    });
    expect(patch).toMatchObject({
      ageCheckRequired: false,
      identityCheckRequired: false,
      ageVerified: false,
      identityVerified: false,
      identityType: null,
      identityVerifiedAt: null,
    });
  });

  it("blocks a safe-drop on a regulated stop", () => {
    expect(
      reasonOf(() =>
        assertRegulatedDeliverySatisfied({
          requirements: AGE,
          capture: { safeDropEnabled: true, signatureUrl: "sig.png", ageVerified: true },
        }),
      ),
    ).toBe("SAFE_DROP_FORBIDDEN");
  });

  it("requires a signature on a regulated stop", () => {
    expect(
      reasonOf(() =>
        assertRegulatedDeliverySatisfied({ requirements: AGE, capture: { ageVerified: true } }),
      ),
    ).toBe("SIGNATURE_REQUIRED");
  });

  it("accepts an already-persisted signature via existingSignatureUrl", () => {
    const patch = assertRegulatedDeliverySatisfied({
      requirements: AGE,
      capture: { ageVerified: true },
      existingSignatureUrl: "prior-sig.png",
    });
    expect(patch.ageVerified).toBe(true);
    expect(patch.ageCheckRequired).toBe(true);
  });

  it("requires the age check when demanded", () => {
    expect(
      reasonOf(() =>
        assertRegulatedDeliverySatisfied({
          requirements: AGE,
          capture: { signatureUrl: "sig.png" },
        }),
      ),
    ).toBe("AGE_CHECK_REQUIRED");
  });

  it("requires the identity check when demanded", () => {
    expect(
      reasonOf(() =>
        assertRegulatedDeliverySatisfied({
          requirements: ID,
          capture: { signatureUrl: "sig.png" },
        }),
      ),
    ).toBe("ID_CHECK_REQUIRED");
  });

  it("requires an identity type once identity is verified", () => {
    expect(
      reasonOf(() =>
        assertRegulatedDeliverySatisfied({
          requirements: ID,
          capture: { signatureUrl: "sig.png", identityVerified: true },
        }),
      ),
    ).toBe("ID_TYPE_REQUIRED");
  });

  it("stamps identityVerifiedAt and keeps identityType when identity is verified", () => {
    const now = new Date("2026-07-10T00:00:00.000Z");
    const patch = assertRegulatedDeliverySatisfied({
      requirements: BOTH,
      now,
      capture: {
        signatureUrl: "sig.png",
        ageVerified: true,
        identityVerified: true,
        identityType: "DRIVERS_LICENSE",
      },
    });
    expect(patch).toEqual({
      ageCheckRequired: true,
      identityCheckRequired: true,
      ageVerified: true,
      identityVerified: true,
      identityType: "DRIVERS_LICENSE",
      identityVerifiedAt: now,
    });
  });

  it("clears identityType/identityVerifiedAt when identity is not verified", () => {
    const patch = assertRegulatedDeliverySatisfied({
      requirements: NONE,
      capture: { identityVerified: false, identityType: "PASSPORT" },
    });
    expect(patch.identityType).toBeNull();
    expect(patch.identityVerifiedAt).toBeNull();
  });
});

type Item = {
  id?: string;
  trackedCategoryId: string | null;
  product: { trackedCategoryId: string | null } | null;
  order?: { routeRunStopId: string | null } | null;
};

function makeDb(
  cats: Array<{ id: string; requiresAgeCheck: boolean; requiresIdCheck: boolean }>,
  items: Item[],
): { db: RegulatedDeliveryDb; itemQueries: unknown[]; catQueries: unknown[] } {
  const itemQueries: unknown[] = [];
  const catQueries: unknown[] = [];
  const db: RegulatedDeliveryDb = {
    trackedCategory: {
      findMany: async (args) => {
        catQueries.push(args);
        return cats;
      },
    },
    orderItem: {
      findMany: async (args) => {
        itemQueries.push(args);
        return items;
      },
    },
  };
  return { db, itemQueries, catQueries };
}

const AGE_CAT = { id: "age", requiresAgeCheck: true, requiresIdCheck: false };
const ID_CAT = { id: "id", requiresAgeCheck: false, requiresIdCheck: true };
const one = async (db: RegulatedDeliveryDb, orderItemIds?: string[]) =>
  (await stopRegulatedRequirements(db, { stopIds: ["stop"], orderItemIds })).get("stop");

describe("stopRegulatedRequirements (B149 / B186: the one answer for the gate and every open-stop read)", () => {
  it("fast-paths to no requirement with ONE query when the tenant runs no gated category", async () => {
    const { db, itemQueries, catQueries } = makeDb(
      [],
      [{ trackedCategoryId: "c1", product: null, order: { routeRunStopId: "stop" } }],
    );
    const out = await stopRegulatedRequirements(db, { stopIds: ["a", "b", "c"] });
    expect([...out.entries()]).toEqual([
      ["a", NONE],
      ["b", NONE],
      ["c", NONE],
    ]);
    expect(catQueries).toHaveLength(1);
    expect(itemQueries).toHaveLength(0);
  });

  it("resolves the line category from the item snapshot, else the product", async () => {
    const { db } = makeDb(
      [AGE_CAT, ID_CAT],
      [
        {
          trackedCategoryId: null,
          product: { trackedCategoryId: "age" },
          order: { routeRunStopId: "stop" },
        },
        {
          trackedCategoryId: "id",
          product: { trackedCategoryId: null },
          order: { routeRunStopId: "stop" },
        },
        { trackedCategoryId: null, product: null, order: { routeRunStopId: "stop" } },
      ],
    );
    await expect(one(db)).resolves.toEqual(BOTH);
  });

  it("returns no requirement when no line is in a gated category", async () => {
    const { db } = makeDb(
      [AGE_CAT],
      [
        {
          trackedCategoryId: "other",
          product: { trackedCategoryId: "other" },
          order: { routeRunStopId: "stop" },
        },
      ],
    );
    await expect(one(db)).resolves.toEqual(NONE);
  });

  it("attributes each stop's own orders to that stop only, in ONE item query for all stops", async () => {
    const { db, itemQueries } = makeDb(
      [AGE_CAT, ID_CAT],
      [
        { trackedCategoryId: "age", product: null, order: { routeRunStopId: "s1" } },
        { trackedCategoryId: "id", product: null, order: { routeRunStopId: "s2" } },
        { trackedCategoryId: "plain", product: null, order: { routeRunStopId: "s3" } },
      ],
    );
    const out = await stopRegulatedRequirements(db, { stopIds: ["s1", "s2", "s3", "s4"] });
    expect(out.get("s1")).toEqual(AGE);
    expect(out.get("s2")).toEqual(ID);
    expect(out.get("s3")).toEqual(NONE);
    expect(out.get("s4")).toEqual(NONE);
    expect(itemQueries).toHaveLength(1);
    expect(itemQueries[0]).toEqual({
      where: { OR: [{ order: { routeRunStopId: { in: ["s1", "s2", "s3", "s4"] } } }] },
      select: {
        id: true,
        trackedCategoryId: true,
        product: { select: { trackedCategoryId: true } },
        order: { select: { routeRunStopId: true } },
      },
    });
  });

  it("also matches the delivered orderItemIds (closes the unlinked/cross-stop bypass)", async () => {
    const { db, itemQueries } = makeDb(
      [AGE_CAT],
      [{ id: "oi-1", trackedCategoryId: "age", product: null, order: { routeRunStopId: null } }],
    );
    await expect(one(db, ["oi-1", "oi-2"])).resolves.toEqual(AGE);
    expect(itemQueries[0]).toEqual(
      expect.objectContaining({
        where: {
          OR: [{ order: { routeRunStopId: { in: ["stop"] } } }, { id: { in: ["oi-1", "oi-2"] } }],
        },
      }),
    );
  });

  it("refuses orderItemIds for more than one stop (they belong to a single completion)", async () => {
    const { db } = makeDb([AGE_CAT], []);
    await expect(
      stopRegulatedRequirements(db, { stopIds: ["a", "b"], orderItemIds: ["oi-1"] }),
    ).rejects.toThrow(/exactly one stop/);
  });
});

describe("stopRegulatedRequirementsOne", () => {
  it("is the single-stop form of the same answer", async () => {
    const { db } = makeDb(
      [ID_CAT],
      [{ trackedCategoryId: "id", product: null, order: { routeRunStopId: "stop" } }],
    );
    await expect(stopRegulatedRequirementsOne(db, { stopId: "stop" })).resolves.toEqual(ID);
  });
});

describe("B149: the refusal reasons the clients have a line for", () => {
  // The server sends a structured `reason`; web and mobile pick the driver-facing line from it
  // (packages/types/regulated-pod-copy.ts). Read as text so the api takes no runtime import of the types package.
  it("are exactly the reasons assertRegulatedDeliverySatisfied can throw", () => {
    const here = readFileSync(join(__dirname, "regulated-delivery.ts"), "utf8");
    const copy = readFileSync(
      join(__dirname, "..", "..", "..", "..", "packages", "types", "regulated-pod-copy.ts"),
      "utf8",
    );
    const thrown = [...here.matchAll(/reason: "([A-Z_]+)"/g)].map((m) => m[1]);
    const list = /REGULATED_POD_REASONS = \[([\s\S]*?)\] as const/.exec(copy)?.[1] ?? "";
    const withLine = [...list.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]);
    expect(thrown.length).toBeGreaterThan(0);
    expect([...new Set(thrown)].sort()).toEqual([...withLine].sort());
  });
});
