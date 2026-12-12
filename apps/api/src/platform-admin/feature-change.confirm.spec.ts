/**
 * W-1954 A1c: the change set's dry run says how much the admin must confirm (`confirm`) and what the business loses
 * (`lost`), and two saves are refused before anything is written: a free grant with no end choice, and a DENY on a
 * feature a charged extra still serves. Pure mocks at the module boundary; the 409 cause is in the DB spec.
 *
 * Fixture: plan STARTER holds `recurring_routes` and lacks `ocr`. The acme business has no override rows.
 * Oracles by hand (decision.md Q5): a tick when a paid feature is given free or the business loses something, nothing
 * for a change that gives back what the plan already gives or turns off what was never on.
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { FeatureChangeService } from "./feature-change.service";

const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();
const catalog = {
  id: "v1",
  definitions: [
    { planKey: "STARTER", name: "Starter", monthlyPrice: 99, featureFlags: ["recurring_routes"] },
  ],
  addonSkus: [],
};

function build(
  opts: {
    served?: string[];
    stillBilled?: string[];
    withCatalog?: boolean;
    withPreview?: boolean;
    grantOn?: string;
  } = {},
) {
  const served = new Set(opts.served ?? ["recurring_routes"]);
  const prisma = {
    tenant: {
      findUnique: jest.fn().mockResolvedValue({ id: "t1", plan: "STARTER", planVersionId: "v1" }),
    },
    tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
    tenantFeatureOverride: {
      findMany: jest.fn().mockResolvedValue(
        opts.grantOn
          ? [
              {
                id: "o1",
                featureKey: opts.grantOn,
                effect: "GRANT",
                kind: "COMP",
                reason: "acme pilot",
                expiresAt: null,
                revokedAt: null,
                createdAt: new Date(0),
              },
            ]
          : [],
      ),
    },
    tenantFeatureConfig: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const byKey = new Map(
    ["ocr", "recurring_routes"].map((k) => [
      k,
      { effective: served.has(k), strict: served.has(k), charged: false },
    ]),
  );
  const authority = {
    resolveAll: jest.fn().mockResolvedValue({ planKey: "STARTER", catalogVersionId: "v1", byKey }),
    invalidate: jest.fn(),
  };
  const planCatalog = {
    getPublishedVersion: jest.fn().mockResolvedValue(catalog),
    getVersionForTenant: jest.fn().mockResolvedValue(catalog),
  };
  const preview = {
    preview: jest.fn().mockResolvedValue({ stillBilled: opts.stillBilled ?? [] }),
  };
  const svc = new FeatureChangeService(
    prisma as never,
    {} as never,
    authority as never,
    (opts.withCatalog === false ? undefined : planCatalog) as never,
    (opts.withPreview === false ? undefined : preview) as never,
  );
  return { svc, preview };
}

const dry = (svc: FeatureChangeService, changes: Record<string, unknown>[]) =>
  svc.preview("t1", {
    expected: "x".repeat(8),
    reason: "acme pilot",
    changes,
  } as never) as Promise<{
    confirm: string;
    lost: { key: string; why: string }[];
  }>;
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return { e, body: (e as { getResponse: () => Record<string, unknown> }).getResponse() };
  }
};

describe("W-1954 A1c: dry run confirm and what is lost", () => {
  it("a free grant of a feature the plan lacks asks for a tick and loses nothing", async () => {
    const { svc } = build();
    const r = await dry(svc, [{ key: "ocr", action: "GRANT", expiresAt: FUTURE }]);
    expect(r.confirm).toBe("tick");
    expect(r.lost).toEqual([]);
  });

  it("a DENY of a feature the business has asks for a tick and names what is lost", async () => {
    const { svc } = build();
    const r = await dry(svc, [{ key: "recurring_routes", action: "DENY" }]);
    expect(r.confirm).toBe("tick");
    expect(r.lost).toEqual([{ key: "recurring_routes", why: "denied" }]);
  });

  it("nothing lost and nothing given free is confirm none: a DENY of a feature that is not on, a grant the plan already gives", async () => {
    const { svc } = build();
    expect((await dry(svc, [{ key: "ocr", action: "DENY" }])).confirm).toBe("none");
    const back = await dry(svc, [{ key: "recurring_routes", action: "GRANT" }]);
    expect(back.confirm).toBe("none");
    expect(back.lost).toEqual([]);
  });
});

describe("W-1954 A1c: clearing a free grant", () => {
  it("clearing a free grant the plan does not back asks for a tick and names what is lost", async () => {
    const { svc } = build({ grantOn: "ocr", served: ["ocr"] });
    const r = await dry(svc, [{ key: "ocr", action: "CLEAR" }]);
    expect(r.confirm).toBe("tick");
    expect(r.lost).toEqual([{ key: "ocr", why: "grant_removed" }]);
  });

  it("clearing an exception on a feature the plan gives loses nothing", async () => {
    const { svc } = build({ grantOn: "recurring_routes" });
    const r = await dry(svc, [{ key: "recurring_routes", action: "CLEAR" }]);
    expect(r).toMatchObject({ confirm: "none", lost: [] });
  });
});

describe("W-1954 A1c: a free grant needs an end choice", () => {
  it("GRANT on a key the plan lacks without expiresAt is refused END_DATE_REQUIRED, naming the key", async () => {
    const { svc } = build();
    const r = await refusal(dry(svc, [{ key: "ocr", action: "GRANT" }]));
    expect(r?.e).toBeInstanceOf(BadRequestException);
    expect(r?.body).toMatchObject({ code: API_ERROR_CODES.END_DATE_REQUIRED, key: "ocr" });
  });

  it("expiresAt present as null (No end date, chosen) passes, and so does a date", async () => {
    const { svc } = build();
    expect((await dry(svc, [{ key: "ocr", action: "GRANT", expiresAt: null }])).confirm).toBe(
      "tick",
    );
    expect((await dry(svc, [{ key: "ocr", action: "GRANT", expiresAt: FUTURE }])).confirm).toBe(
      "tick",
    );
  });

  it("when the plan cannot be read the grant still asks for the end choice", async () => {
    const { svc } = build({ withCatalog: false });
    const r = await refusal(dry(svc, [{ key: "ocr", action: "GRANT" }]));
    expect(r?.body).toMatchObject({ code: API_ERROR_CODES.END_DATE_REQUIRED });
  });
});

describe("W-1954 A1c: a DENY on a feature a charged extra serves is refused", () => {
  it("DENY on ocr while the extra is billed is refused EXTRA_STILL_BILLED, naming the key", async () => {
    const { svc, preview } = build({ served: ["ocr"], stillBilled: ["ocr"] });
    const r = await refusal(dry(svc, [{ key: "ocr", action: "DENY" }]));
    expect(r?.e).toBeInstanceOf(ConflictException);
    expect(r?.body).toMatchObject({ code: API_ERROR_CODES.EXTRA_STILL_BILLED, key: "ocr" });
    expect(preview.preview).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({
        overrides: [expect.objectContaining({ featureKey: "ocr", effect: "DENY" })],
      }),
    );
  });

  it("a DENY with no preview service wired fails loudly instead of skipping the check", async () => {
    const { svc } = build({ withPreview: false });
    await expect(dry(svc, [{ key: "recurring_routes", action: "DENY" }])).rejects.toThrow(
      "FeaturePreviewService is not provided",
    );
  });

  it("guard: a DENY on a feature no charged extra serves is not refused", async () => {
    const { svc } = build({ stillBilled: [] });
    expect((await dry(svc, [{ key: "recurring_routes", action: "DENY" }])).confirm).toBe("tick");
  });
});
