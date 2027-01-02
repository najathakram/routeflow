import * as fs from "fs";
import * as path from "path";
import { BadRequestException, ConflictException } from "@nestjs/common";
import type { BlockedLine } from "@routeflow/types";
import {
  decideStaffWrite,
  noRestrictionOverride,
  warningHash,
  type GateLine,
  type HeldLine,
  type StaffJudgement,
} from "./restriction-warning";
import type { StaffBreachDetail } from "./staff-breaches";
import {
  DRIVER_RESTRICTION_BLOCK_MESSAGE,
  RESTRICTION_OVERRIDE_REASON_MAX,
  RESTRICTION_OVERRIDE_REASON_MIN,
  SUPPORT_SESSION_RESTRICTION_BLOCK_MESSAGE,
} from "./override-constants";

/**
 * Row 510: the warning-and-override protocol (pure). Every owner pin of the protocol that needs no database: the 409
 * body and its hash, the resubmit, the stale hash, the reason bounds and the formula guard, an override on a line that
 * is not breached, who may override, sticky coverage, and the re-judge under the lock.
 */
const OPERATOR = { role: "OPERATOR", sub: "user-op", deniedGroups: [] as string[] };
const breach = (productId: string, ruleIds: string[], over: Partial<StaffBreachDetail> = {}) =>
  ({
    productId,
    productName: `Product ${productId}`,
    outcome: "BLOCK",
    ruleIds,
    rules: ruleIds.map((id) => ({
      id,
      kind: "STATE_HIT" as const,
      states: ["CA"],
      legal: true,
      reason: "State ban",
    })),
    unknownProduct: false,
    state: "CA",
    ...over,
  }) as StaffBreachDetail;
const judgement = (
  breaches: StaffBreachDetail[],
  basis: "CUSTOMER" | "STORE" = "CUSTOMER",
): StaffJudgement => ({
  // as the engine answers: nothing breached is ALLOW (an empty BLOCK / INDETERMINATE is the fail-closed case below)
  outcome:
    breaches.length === 0
      ? "ALLOW"
      : breaches.some((b) => b.outcome === "BLOCK")
        ? "BLOCK"
        : "INDETERMINATE",
  reasons: breaches.map((b): BlockedLine => ({
    productId: b.productId,
    productName: b.productName,
    ruleId: b.ruleIds[0] ?? null,
    reason: "STATE_BAN",
    message: `"${b.productName}" can't be sold to a customer in CA`,
  })),
  breaches,
  basis,
});
const blocked = jest.fn(
  (reasons: BlockedLine[], message?: string, lines?: unknown) =>
    new ConflictException({
      code: "SELLING_RESTRICTED",
      message: message ?? "blocked",
      blockedLines: reasons,
      ...(lines ? { lines } : {}),
    }),
);
const lines: GateLine[] = [
  { productId: "p1", lineKey: "n:0" },
  { productId: "p2", lineKey: "n:1" },
];
const base = (over: Record<string, unknown> = {}) => ({
  judgement: judgement([breach("p1", ["r1"])]),
  lines,
  principal: OPERATOR,
  customerId: "cust-1",
  blocked,
  ...over,
});
/** Run `fn`, return what it threw (or fail). */
const thrown = (fn: () => unknown): any => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected a throw");
};
const warn = () => thrown(() => decideStaffWrite(base())).getResponse();

describe("decideStaffWrite: the warning", () => {
  it("a breach with no acknowledgement is a 409 RESTRICTION_WARNING with the lines and a hash", () => {
    const e = thrown(() => decideStaffWrite(base()));
    expect(e).toBeInstanceOf(ConflictException);
    const body = e.getResponse();
    expect(body.code).toBe("RESTRICTION_WARNING");
    expect(body.warningHash).toMatch(/^rw1:[0-9a-f]{64}$/);
    expect(body.lines).toEqual([
      {
        lineKey: "n:0",
        productId: "p1",
        displayName: "Product p1",
        outcome: "BLOCK",
        rules: [
          {
            id: "r1",
            states: ["CA"],
            legal: true,
            reasonText: "Restricted in CA: State ban.",
          },
        ],
      },
    ]);
  });

  it("nothing breached is no warning and no stamp", () => {
    const d = decideStaffWrite(base({ judgement: judgement([]) }));
    expect(d.stamps).toEqual([]);
    expect(d.active).toBe(false);
  });

  it.each(["BLOCK", "INDETERMINATE"] as const)(
    "fails closed: an engine %s with no breach to warn on is the hard block, never a sale",
    (outcome) => {
      const reasons: BlockedLine[] = [
        {
          productId: "p1",
          productName: "Gummies",
          ruleId: "r1",
          reason: "STATE_BAN",
          message: "x",
        },
      ];
      const e = thrown(() =>
        decideStaffWrite(
          base({ judgement: { outcome, reasons, breaches: [], basis: "CUSTOMER" } }),
        ),
      );
      expect(e.getResponse()).toMatchObject({ code: "SELLING_RESTRICTED", blockedLines: reasons });
    },
  );

  it("an OPERATOR whose ORDERS group is denied may not override: the hard block, not the warning", () => {
    const e = thrown(() =>
      decideStaffWrite(base({ principal: { ...OPERATOR, deniedGroups: ["ORDERS"] } })),
    );
    expect(e.getResponse()).toMatchObject({ code: "SELLING_RESTRICTED" });
  });

  describe("legal copy", () => {
    const textOf = (b: StaffBreachDetail, basis: "CUSTOMER" | "STORE" = "CUSTOMER") =>
      thrown(() => decideStaffWrite(base({ judgement: judgement([b], basis) }))).getResponse()
        .lines[0].rules[0].reasonText;

    it("a state rule names the state; a federal rule says everywhere", () => {
      expect(textOf(breach("p1", ["r1"]))).toBe("Restricted in CA: State ban.");
      expect(
        textOf(
          breach("p1", ["f"], {
            rules: [{ id: "f", kind: "FEDERAL", states: [], legal: true, reason: "x" }],
          }),
        ),
      ).toBe("Restricted everywhere: x.");
    });

    it("a malformed rule quotes the admin's reason; an unresolved state asks for the address (the store's on a store basis)", () => {
      expect(
        textOf(
          breach("p1", ["m"], {
            rules: [
              { id: "m", kind: "MALFORMED_STATE", states: [], legal: true, reason: "No gummies" },
            ],
          }),
        ),
      ).toBe("Restricted: No gummies.");
      const pending = breach("p1", ["s"], {
        outcome: "INDETERMINATE",
        state: null,
        rules: [{ id: "s", kind: "STATE_UNRESOLVED", states: ["CA"], legal: true, reason: "x" }],
      });
      expect(textOf(pending)).toBe(
        "This customer's state can't be determined — add or correct the customer's address.",
      );
      expect(textOf(pending, "STORE")).toMatch(/store's state can't be determined/);
    });

    const withRule = (
      over: Partial<StaffBreachDetail["rules"][number]>,
      state: string | null = "CA",
    ) =>
      breach("p1", ["r1"], {
        state,
        rules: [
          {
            id: "r1",
            kind: "STATE_HIT" as const,
            states: ["CA"],
            legal: true,
            reason: "x",
            ...over,
          },
        ],
      });

    it("a rule that is not a legal ban reads 'Limited for this sale', with the business's own reason (SA-947)", () => {
      expect(textOf(withRule({ legal: false, reason: "Keep under 50 a week" }))).toBe(
        "Limited for this sale: Keep under 50 a week.",
      );
      // the same lead whatever the rule's kind: a federal-shaped rule that is not legal is still a limit, never a ban
      expect(textOf(withRule({ kind: "FEDERAL", states: [], legal: false, reason: "Cap" }))).toBe(
        "Limited for this sale: Cap.",
      );
    });

    it("an empty or blank reason leaves just the lead and one stop, never 'lead: .'", () => {
      expect(textOf(withRule({ legal: false, reason: "   " }))).toBe("Limited for this sale.");
      expect(textOf(withRule({ reason: "" }))).toBe("Restricted in CA.");
      expect(textOf(withRule({ kind: "FEDERAL", states: [], reason: " " }))).toBe(
        "Restricted everywhere.",
      );
    });

    it("a reason that already ends a sentence gets no second stop, and one that does not gets exactly one", () => {
      expect(textOf(withRule({ reason: "No gummies." }))).toBe("Restricted in CA: No gummies.");
      expect(textOf(withRule({ reason: "Really!" }))).toBe("Restricted in CA: Really!");
      expect(textOf(withRule({ reason: "Why?" }))).toBe("Restricted in CA: Why?");
      expect(textOf(withRule({ reason: "  State ban  " }))).toBe("Restricted in CA: State ban.");
    });

    it("a state hit that somehow carries no state still reads as a restriction, never 'in null' (SA-961 guard)", () => {
      expect(textOf(withRule({ reason: "State ban" }, null))).toBe("Restricted: State ban.");
    });

    it("an unknown product uses the engine's own message and 'Unknown product'", () => {
      const ghost = breach("ghost", [], {
        outcome: "INDETERMINATE",
        productName: "Unknown product",
        unknownProduct: true,
        rules: [],
        state: null,
      });
      const j = judgement([ghost]);
      j.reasons[0].message =
        "A product on this order can't be checked against selling restrictions.";
      const body = thrown(() =>
        decideStaffWrite(base({ judgement: j, lines: [{ productId: "ghost", lineKey: "n:0" }] })),
      ).getResponse();
      expect(body.lines[0].displayName).toBe("Unknown product");
      expect(body.lines[0].rules[0].reasonText).toMatch(/can't be checked/);
    });
  });
});

describe("decideStaffWrite: the resubmit", () => {
  const ack = (over: Record<string, unknown> = {}) => ({
    restrictionOverrides: [{ lineKey: "n:0", reason: "  Customer is licensed  " }],
    warningHash: warn().warningHash,
    ...over,
  });

  it("the stamp stores the trimmed reason and the SORTED ruleId:STATE keys of the breach", () => {
    const j = judgement([breach("p1", ["rb", "ra"])]);
    const hash = thrown(() => decideStaffWrite(base({ judgement: j }))).getResponse().warningHash;
    const d = decideStaffWrite(
      base({
        judgement: j,
        ack: {
          restrictionOverrides: [{ lineKey: "n:0", reason: "  Licensed buyer  " }],
          warningHash: hash,
        },
      }),
    );
    expect(d.stamps).toEqual([
      {
        lineKey: "n:0",
        productId: "p1",
        reason: "Licensed buyer",
        ruleIds: ["ra:CA", "rb:CA"],
      },
    ]);
  });

  it("the acknowledged resubmit stamps each warned line", () => {
    const d = decideStaffWrite(base({ ack: ack() }));
    expect(d.stamps).toEqual([
      { lineKey: "n:0", productId: "p1", reason: "Customer is licensed", ruleIds: ["r1:CA"] },
    ]);
    expect(d.warningHash).toBe(warn().warningHash);
  });

  it("a stale hash is a 409 again with the FRESH hash and list", () => {
    const e = thrown(() => decideStaffWrite(base({ ack: ack({ warningHash: "rw1:stale" }) })));
    expect(e.getResponse().code).toBe("RESTRICTION_WARNING");
    expect(e.getResponse().warningHash).toBe(warn().warningHash);
  });

  it("a missing hash, or a warned line left without a reason, is a 409", () => {
    expect(
      thrown(() => decideStaffWrite(base({ ack: ack({ warningHash: undefined }) }))).getResponse()
        .code,
    ).toBe("RESTRICTION_WARNING");
    expect(
      thrown(() => decideStaffWrite(base({ ack: ack({ restrictionOverrides: [] }) }))).getResponse()
        .code,
    ).toBe("RESTRICTION_WARNING");
  });

  it.each([
    ["2 characters", "ab"],
    ["201 characters", "x".repeat(RESTRICTION_OVERRIDE_REASON_MAX + 1)],
    ["only spaces", "     "],
    ["2 characters once trimmed", "  ab  "],
  ])("a reason of %s is a 400 RESTRICTION_OVERRIDE_REASON_INVALID", (_n, reason) => {
    const e = thrown(() =>
      decideStaffWrite(base({ ack: ack({ restrictionOverrides: [{ lineKey: "n:0", reason }] }) })),
    );
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse().code).toBe("RESTRICTION_OVERRIDE_REASON_INVALID");
  });

  it("the bounds are inclusive (3 and 200 pass)", () => {
    for (const len of [RESTRICTION_OVERRIDE_REASON_MIN, RESTRICTION_OVERRIDE_REASON_MAX]) {
      const d = decideStaffWrite(
        base({ ack: ack({ restrictionOverrides: [{ lineKey: "n:0", reason: "y".repeat(len) }] }) }),
      );
      expect(d.stamps[0].reason).toHaveLength(len);
    }
  });

  it.each(["=cmd|' /C calc'!A0", "+1+1", "-2+3", "@SUM(1)"])(
    "a formula-led reason %j is a 400 (a spreadsheet would run it)",
    (reason) => {
      const e = thrown(() =>
        decideStaffWrite(
          base({ ack: ack({ restrictionOverrides: [{ lineKey: "n:0", reason }] }) }),
        ),
      );
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.getResponse().code).toBe("TEXT_CELL_FORMULA_LEAD");
    },
  );

  it("an override naming a line that is not warned is ignored: no error, no stamp", () => {
    const d = decideStaffWrite(
      base({
        ack: ack({
          restrictionOverrides: [
            { lineKey: "n:0", reason: "fine reason" },
            { lineKey: "n:1", reason: "x" }, // p2 is not breached; even an invalid reason on it is ignored
            { lineKey: "n:99", reason: "" },
          ],
        }),
      }),
    );
    expect(d.stamps.map((s) => s.lineKey)).toEqual(["n:0"]);
  });
});

describe("decideStaffWrite: who may override", () => {
  const ackFor = () => ({
    restrictionOverrides: [{ lineKey: "n:0", reason: "Customer is licensed" }],
    warningHash: warn().warningHash,
  });

  it("a DRIVER is hard-blocked with the 'ask the office' message, even with a valid acknowledgement", () => {
    for (const ack of [undefined, ackFor()]) {
      blocked.mockClear();
      const e = thrown(() =>
        decideStaffWrite(base({ principal: { role: "DRIVER", sub: "d" }, ack })),
      );
      expect(e.getResponse()).toMatchObject({
        code: "SELLING_RESTRICTED",
        message: DRIVER_RESTRICTION_BLOCK_MESSAGE,
      });
      expect(blocked).toHaveBeenCalledWith(
        expect.any(Array),
        DRIVER_RESTRICTION_BLOCK_MESSAGE,
        expect.any(Array),
      );
    }
  });

  it("a DRIVER's block carries the per-rule lines (legal flag + text) with no warningHash", () => {
    const e = thrown(() => decideStaffWrite(base({ principal: { role: "DRIVER", sub: "d" } })));
    const body = e.getResponse();
    expect(body.warningHash).toBeUndefined();
    expect(body.lines).toEqual([
      {
        lineKey: "n:0",
        productId: "p1",
        displayName: "Product p1",
        outcome: "BLOCK",
        rules: [
          {
            id: "r1",
            states: ["CA"],
            legal: true,
            reasonText: "Restricted in CA: State ban.",
          },
        ],
      },
    ]);
  });

  it("a SUPER_ADMIN and a system caller (no principal) are hard-blocked too, with the engine's own message", () => {
    for (const principal of [{ role: "SUPER_ADMIN" }, null, undefined]) {
      blocked.mockClear();
      const e = thrown(() => decideStaffWrite(base({ principal, ack: ackFor() })));
      expect(e.getResponse().code).toBe("SELLING_RESTRICTED");
      expect(blocked).toHaveBeenCalledWith(expect.any(Array), undefined, undefined);
    }
  });

  it("OPERATOR and TENANT_ADMIN may override", () => {
    for (const role of ["OPERATOR", "TENANT_ADMIN"]) {
      expect(decideStaffWrite(base({ principal: { role }, ack: ackFor() })).stamps).toHaveLength(1);
    }
  });

  describe("support sessions can't override", () => {
    // A support session mints a TENANT_ADMIN token that carries impersonatedBy; the stamp and the audit row would
    // otherwise credit the account admin with a sale a support agent made.
    const session = { role: "TENANT_ADMIN", sub: "admin-1", impersonatedBy: "support-1" };

    it("a TENANT_ADMIN token carrying impersonatedBy is hard-blocked with 'Ask the account admin', even with a valid acknowledgement", () => {
      for (const ack of [undefined, ackFor()]) {
        blocked.mockClear();
        const e = thrown(() => decideStaffWrite(base({ principal: session, ack })));
        expect(e.getResponse()).toMatchObject({
          code: "SELLING_RESTRICTED",
          message: SUPPORT_SESSION_RESTRICTION_BLOCK_MESSAGE,
        });
        expect(e.getResponse().warningHash).toBeUndefined();
        expect(blocked).toHaveBeenCalledWith(
          expect.any(Array),
          SUPPORT_SESSION_RESTRICTION_BLOCK_MESSAGE,
          expect.any(Array),
        );
      }
    });

    it("the block carries the same per-rule legal lines a driver's does (the shared modal shows them)", () => {
      const support = thrown(() => decideStaffWrite(base({ principal: session }))).getResponse();
      const driver = thrown(() =>
        decideStaffWrite(base({ principal: { role: "DRIVER", sub: "d" } })),
      ).getResponse();
      expect(support.code).toBe("SELLING_RESTRICTED");
      expect(support.lines).toEqual(driver.lines);
      expect(support.lines[0].rules[0]).toMatchObject({ legal: true });
    });

    it("an OPERATOR in a support session is blocked too; null / undefined impersonatedBy is an ordinary session", () => {
      expect(
        thrown(() =>
          decideStaffWrite(
            base({ principal: { role: "OPERATOR", sub: "op", impersonatedBy: "s" } }),
          ),
        ).getResponse().message,
      ).toBe(SUPPORT_SESSION_RESTRICTION_BLOCK_MESSAGE);
      for (const impersonatedBy of [null, undefined, ""]) {
        expect(
          decideStaffWrite(
            base({ principal: { role: "TENANT_ADMIN", sub: "a", impersonatedBy }, ack: ackFor() }),
          ).stamps,
        ).toHaveLength(1);
      }
    });

    it("a covered product in a support session is not blocked (nothing new is sold)", () => {
      const d = decideStaffWrite(
        base({
          principal: session,
          held: [
            {
              id: "li-p1",
              productId: "p1",
              status: "PENDING",
              restrictionOverrideReason: "earlier",
              restrictionOverrideBy: "someone-else",
              restrictionOverrideAt: new Date("2026-10-01T00:00:00Z"),
              restrictionOverrideRuleIds: ["r1:CA"],
            },
          ],
        }),
      );
      expect(d.stamps).toEqual([]);
    });
  });

  it("the stamp target carries impersonatedBy into the audit row (a stamp that still happens through a support path)", async () => {
    const created: any[] = [];
    const tx = {
      orderItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "li-1",
            productId: "p1",
            status: "PENDING",
            restrictionOverrideReason: null,
            restrictionOverrideBy: null,
            restrictionOverrideAt: null,
            restrictionOverrideRuleIds: [],
          },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: jest.fn(async ({ data }: any) => created.push(data)) },
    };
    const d = decideStaffWrite(
      base({
        ack: ackFor(),
        target: {
          document: "ORDER",
          tenantId: "t1",
          by: "user-op",
          impersonatedBy: "support-1",
        },
      }),
    );
    await d.stamp(tx as never, "o1");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ userId: "user-op", impersonatedBy: "support-1" });
  });
});

describe("decideStaffWrite: sticky coverage", () => {
  const stamp = (productId: string, ruleIds: string[], id = `li-${productId}`): HeldLine => ({
    id,
    productId,
    status: "PENDING",
    restrictionOverrideReason: "earlier reason",
    restrictionOverrideBy: "user-op",
    restrictionOverrideAt: new Date("2026-10-01T00:00:00Z"),
    restrictionOverrideRuleIds: ruleIds,
  });

  it("a product already carrying a stamp that covers its rules never warns again", () => {
    const d = decideStaffWrite(base({ held: [stamp("p1", ["r1:CA"])] }));
    expect(d.stamps).toEqual([]);
    expect(d.carried).toEqual([expect.objectContaining({ productId: "p1" })]);
  });

  it("a stamp that is a SUPERSET of the breach's rules still covers (a rule since lifted)", () => {
    expect(decideStaffWrite(base({ held: [stamp("p1", ["r1:CA", "r0:CA"])] })).stamps).toEqual([]);
  });

  it("a NEW rule id on a covered product warns again", () => {
    const j = judgement([breach("p1", ["r1", "r2"])]);
    expect(
      thrown(() =>
        decideStaffWrite(base({ judgement: j, held: [stamp("p1", ["r1:CA"])] })),
      ).getResponse().code,
    ).toBe("RESTRICTION_WARNING");
  });

  it("a product the document does not hold (a swap or an add) warns, whatever else is stamped", () => {
    expect(
      thrown(() => decideStaffWrite(base({ held: [stamp("p9", ["r1:CA"])] }))).getResponse().code,
    ).toBe("RESTRICTION_WARNING");
  });

  describe("a stamp is by (rule id, judged state)", () => {
    const at = (state: string | null, outcome: "BLOCK" | "INDETERMINATE" = "BLOCK") =>
      judgement([breach("p1", ["r1"], { state, outcome })]);

    it("an INDETERMINATE override (stored r1:UNKNOWN) does not cover the same rule once the state resolves to CA", () => {
      const held = [stamp("p1", ["r1:UNKNOWN"])];
      expect(
        thrown(() => decideStaffWrite(base({ judgement: at("CA"), held }))).getResponse().code,
      ).toBe("RESTRICTION_WARNING");
      // and an unresolved sale is covered by it
      expect(decideStaffWrite(base({ judgement: at(null, "INDETERMINATE"), held })).stamps).toEqual(
        [],
      );
    });

    it("a stamp for the same rule at ANOTHER state (a store sale at TX, now a delivery into CA) warns again", () => {
      const held = [stamp("p1", ["r1:TX"])];
      expect(
        thrown(() => decideStaffWrite(base({ judgement: at("CA"), held }))).getResponse().code,
      ).toBe("RESTRICTION_WARNING");
      expect(decideStaffWrite(base({ judgement: at("TX"), held })).stamps).toEqual([]);
    });

    it("a stamp must hold EVERY current (rule, state) pair: a second rule at the same state warns", () => {
      const j = judgement([breach("p1", ["r1", "r2"])]);
      expect(
        thrown(() =>
          decideStaffWrite(base({ judgement: j, held: [stamp("p1", ["r1:CA"])] })),
        ).getResponse().code,
      ).toBe("RESTRICTION_WARNING");
      expect(
        decideStaffWrite(base({ judgement: j, held: [stamp("p1", ["r2:CA", "r1:CA"])] })).stamps,
      ).toEqual([]);
    });

    it("the same rule at the same state is still covered after a quantity change (no state change)", () => {
      const j = judgement([breach("p1", ["r1"])]);
      const d = decideStaffWrite(
        base({
          judgement: j,
          lines: [{ productId: "p1", lineKey: "l:li-p1", qtyDelta: 5 }],
          held: [stamp("p1", ["r1:CA"])],
        }),
      );
      expect(d.stamps).toEqual([]);
    });

    describe("W-748 Q2 (SA-958): the import marker covers the imported quantity only", () => {
      const imported = (productId: string): HeldLine => ({
        ...stamp(productId, ["r1:CA"]),
        restrictionOverrideReason: "Imported (historical)",
      });
      const j = judgement([breach("p1", ["r1"])]);
      const edit = (qtyDelta: number, held: HeldLine[]) =>
        base({ judgement: j, lines: [{ productId: "p1", lineKey: "l:li-p1", qtyDelta }], held });

      it("a quantity INCREASE on an imported line is judged again: it warns (needs a fresh reason)", () => {
        expect(thrown(() => decideStaffWrite(edit(5, [imported("p1")]))).getResponse().code).toBe(
          "RESTRICTION_WARNING",
        );
      });

      it("a decrease or an unchanged quantity keeps the import marker's cover AND carries the marker onto recreated lines", () => {
        for (const delta of [-2, 0]) {
          const d = decideStaffWrite(edit(delta, [imported("p1")]));
          expect(d.stamps).toEqual([]);
          // Carried: a decreased-and-recreated imported line keeps its "Imported (historical)" stamp (M3 mutant guard).
          expect(d.carried).toEqual([
            {
              productId: "p1",
              stamp: expect.objectContaining({
                restrictionOverrideReason: "Imported (historical)",
                restrictionOverrideRuleIds: ["r1:CA"],
              }),
            },
          ]);
        }
      });

      it("a NEW second line of the imported product (a new lineKey) is judged: it warns on that line only", () => {
        const e = thrown(() =>
          decideStaffWrite(
            base({
              judgement: j,
              lines: [
                { productId: "p1", lineKey: "l:li-p1", qtyDelta: 0 },
                { productId: "p1", lineKey: "n:1", qtyDelta: 3 },
              ],
              held: [imported("p1")],
            }),
          ),
        );
        expect(e.getResponse().code).toBe("RESTRICTION_WARNING");
        expect(e.getResponse().lines.map((l: { lineKey: string }) => l.lineKey)).toEqual(["n:1"]);
      });

      it("control: the same increase on a line a STAFF member overrode stays covered (row 510 sticky coverage)", () => {
        expect(decideStaffWrite(edit(5, [stamp("p1", ["r1:CA"])])).stamps).toEqual([]);
      });

      it("a product with BOTH an imported line and a staff-overridden line stays covered for an increase", () => {
        expect(
          decideStaffWrite(edit(5, [imported("p1"), stamp("p1", ["r1:CA"], "li-2")])).stamps,
        ).toEqual([]);
      });

      it("the fresh override replaces the marker: the increase is stamped with the staff reason, the marker is not carried", () => {
        const hash = thrown(() => decideStaffWrite(edit(5, [imported("p1")]))).getResponse()
          .warningHash;
        const d = decideStaffWrite({
          ...edit(5, [imported("p1")]),
          ack: {
            restrictionOverrides: [{ lineKey: "l:li-p1", reason: "Customer reorder approved" }],
            warningHash: hash,
          },
        });
        expect(d.stamps).toEqual([
          expect.objectContaining({ lineKey: "l:li-p1", reason: "Customer reorder approved" }),
        ]);
        expect(d.carried).toEqual([]);
      });
    });

    it("the warning hash binds the judged state: the same rule and outcome at TX is a different acknowledgement", () => {
      const caHash = thrown(() => decideStaffWrite(base({ judgement: at("CA") }))).getResponse()
        .warningHash;
      const txHash = thrown(() => decideStaffWrite(base({ judgement: at("TX") }))).getResponse()
        .warningHash;
      expect(caHash).not.toBe(txHash);
    });

    it("an INDETERMINATE acknowledgement stamps r1:UNKNOWN", () => {
      const j = at(null, "INDETERMINATE");
      const hash = thrown(() => decideStaffWrite(base({ judgement: j }))).getResponse().warningHash;
      const d = decideStaffWrite(
        base({
          judgement: j,
          ack: {
            restrictionOverrides: [{ lineKey: "n:0", reason: "Address on file next week" }],
            warningHash: hash,
          },
        }),
      );
      expect(d.stamps[0].ruleIds).toEqual(["r1:UNKNOWN"]);
    });
  });

  it("a CANCELLED stamped line does not cover", () => {
    const cancelled = { ...stamp("p1", ["r1:CA"]), status: "CANCELLED" };
    expect(thrown(() => decideStaffWrite(base({ held: [cancelled] }))).getResponse().code).toBe(
      "RESTRICTION_WARNING",
    );
  });
});

describe("warning rows: one per ADDING line of an uncovered product", () => {
  it("a delta <= 0 sibling line gets no row, a new / positive line does", () => {
    const body = thrown(() =>
      decideStaffWrite(
        base({
          lines: [
            { productId: "p1", lineKey: "l:a", qtyDelta: -2 },
            { productId: "p1", lineKey: "n:3", qtyDelta: 3 },
            { productId: "p1", lineKey: "n:4" },
          ],
        }),
      ),
    ).getResponse();
    expect(body.lines.map((l: { lineKey: string }) => l.lineKey)).toEqual(["n:3", "n:4"]);
  });
});

describe("warningHash", () => {
  const rows = [
    { lineKey: "n:1", productId: "p2", outcome: "BLOCK", ruleIds: ["b", "a"] },
    { lineKey: "n:0", productId: "p1", outcome: "BLOCK", ruleIds: ["r1"] },
  ];

  it("is stable under row order and rule-id order", () => {
    const reordered = [{ ...rows[1] }, { ...rows[0], ruleIds: ["a", "b"] }];
    expect(warningHash(rows, "c", "CUSTOMER")).toBe(warningHash(reordered, "c", "CUSTOMER"));
  });

  it("changes with a new rule id, the customer, the basis, the outcome or a line", () => {
    const h = warningHash(rows, "c", "CUSTOMER");
    expect(
      warningHash([{ ...rows[0], ruleIds: ["b", "a", "z"] }, rows[1]], "c", "CUSTOMER"),
    ).not.toBe(h);
    expect(warningHash(rows, "other", "CUSTOMER")).not.toBe(h);
    expect(warningHash(rows, "c", "STORE")).not.toBe(h);
    expect(
      warningHash([{ ...rows[0], outcome: "INDETERMINATE" }, rows[1]], "c", "CUSTOMER"),
    ).not.toBe(h);
    expect(warningHash([rows[0]], "c", "CUSTOMER")).not.toBe(h);
  });

  it("ignores display text (a copy change never invalidates an acknowledgement)", () => {
    const a = warn().warningHash;
    const b = thrown(() =>
      decideStaffWrite(
        base({
          judgement: judgement([
            breach("p1", ["r1"], {
              productName: "Renamed",
              rules: [
                {
                  id: "r1",
                  kind: "STATE_HIT",
                  states: ["CA"],
                  legal: true,
                  reason: "Another reason",
                },
              ],
            }),
          ]),
        }),
      ),
    ).getResponse().warningHash;
    expect(b).toBe(a);
  });
});

describe("recheck under the write's lock", () => {
  const ackFor = () => ({
    restrictionOverrides: [{ lineKey: "l:li-p1", reason: "Customer is licensed" }],
    warningHash: thrown(() =>
      decideStaffWrite(
        base({
          lines: [{ productId: "p1", lineKey: "l:li-p1" }],
          held: [],
        }),
      ),
    ).getResponse().warningHash,
  });
  const oneLine: GateLine[] = [{ productId: "p1", lineKey: "l:li-p1" }];
  const stamped: HeldLine = {
    id: "li-p1",
    productId: "p1",
    status: "PENDING",
    restrictionOverrideReason: "earlier",
    restrictionOverrideBy: "user-op",
    restrictionOverrideAt: new Date("2026-10-01T00:00:00Z"),
    restrictionOverrideRuleIds: ["r1:CA"],
  };

  it("an acknowledged write whose lines are unchanged under the lock passes, and carries held stamps", () => {
    const d = decideStaffWrite(base({ lines: oneLine, ack: ackFor() }));
    const final = d.recheck([{ id: "li-p1", productId: "p1", status: "PENDING" }]);
    expect(final.stamps).toHaveLength(1);
    const withHeld = decideStaffWrite(base({ lines: oneLine, held: [stamped] })).recheck([stamped]);
    expect(withHeld.carried).toEqual([expect.objectContaining({ productId: "p1" })]);
    expect(withHeld.heldStamped.get("li-p1")).toBe("p1");
  });

  it("a stamp that covered the product pre-lock and was CLEARED under it is a 409 with the fresh list (hash changed under the lock)", () => {
    const d = decideStaffWrite(base({ lines: oneLine, held: [stamped] })); // covered: no warning
    const e = thrown(() => d.recheck([{ id: "li-p1", productId: "p1", status: "PENDING" }]));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse().code).toBe("RESTRICTION_WARNING");
    expect(e.getResponse().lines.map((l: { lineKey: string }) => l.lineKey)).toEqual(["l:li-p1"]);
  });

  it("a DRIVER's recheck that finds an uncovered product is the hard block, never a warning", () => {
    const d = decideStaffWrite(
      base({ principal: { role: "DRIVER" }, lines: oneLine, judgement: judgement([]) }),
    );
    expect(d.stamps).toEqual([]);
    const withBreach = decideStaffWrite(
      base({ principal: { role: "DRIVER" }, lines: oneLine, held: [stamped] }),
    );
    expect(() => withBreach.recheck([{ id: "li-p1", productId: "p1", status: "PENDING" }])).toThrow(
      ConflictException,
    );
    expect(blocked).toHaveBeenCalledWith(
      expect.any(Array),
      DRIVER_RESTRICTION_BLOCK_MESSAGE,
      expect.any(Array),
    );
  });

  it("the judged lines can be replaced (promote / reopen judge every live line of the locked order)", () => {
    const d = decideStaffWrite(base({ lines: oneLine, held: [stamped] }));
    const e = thrown(() =>
      d.recheck(
        [{ id: "li-new", productId: "p1", status: "PENDING" }],
        [{ productId: "p1", lineKey: "l:li-new" }],
      ),
    );
    expect(e.getResponse().lines[0].lineKey).toBe("l:li-new");
  });
});

describe("noRestrictionOverride", () => {
  it("never warns, carries held stamps on a recheck, and is inactive", () => {
    const d = noRestrictionOverride();
    expect(d.active).toBe(false);
    const held: HeldLine = {
      id: "li-1",
      productId: "p1",
      restrictionOverrideAt: new Date(),
      restrictionOverrideRuleIds: ["r1:CA"],
      restrictionOverrideReason: "x",
      restrictionOverrideBy: "u",
    };
    expect(d.recheck([held]).carried).toHaveLength(1);
  });
});

describe("pins", () => {
  const SRC = path.resolve(__dirname, "..");
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(full, out);
      } else if (e.name.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(e.name)) out.push(full);
    }
    return out;
  };
  const strip = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("NO other source file builds a RESTRICTION_WARNING body (the copy and the hash live in restriction-warning.ts)", () => {
    const offenders = walk(SRC)
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .filter((rel) => {
        const code = strip(fs.readFileSync(path.join(SRC, rel), "utf8"));
        return /RESTRICTION_WARNING|RESTRICTION_OVERRIDE_CODES\.warning/.test(code);
      })
      // the code names themselves
      .filter(
        (rel) =>
          !["common/api-error-codes.ts", "selling-restrictions/override-constants.ts"].includes(
            rel,
          ),
      );
    // offline-create.ts is listed, not excluded: its use is count-pinned by the test below (SA-1134 SHOULD 5)
    // open-answers.ts only reads the code of a refusal, to answer an access with its own ACCESS_PRODUCT_RESTRICTED body (W-3531)
    // restore-sale.ts only reads the code of a refusal, to ask once about the order and the invoice (W-3626)
    expect(offenders).toEqual([
      "auth/access/open-answers.ts",
      "invoices/correction/restore-sale.ts",
      "orders/offline/offline-create.ts",
      "selling-restrictions/restriction-warning.ts",
    ]);
  });

  it("offline-create.ts only NAMES each restriction code, exactly as many times as today, and builds no restriction body (shrink-only)", () => {
    const code = strip(fs.readFileSync(path.join(SRC, "orders/offline/offline-create.ts"), "utf8"));
    const times = (word: string) => code.split(word).length - 1;
    // Its four-code finding list names RESTRICTION_WARNING and SELLING_RESTRICTED once each; the rest is the engine's.
    expect({
      RESTRICTION_WARNING: times("RESTRICTION_WARNING"),
      RESTRICTION_OVERRIDE_REASON_INVALID: times("RESTRICTION_OVERRIDE_REASON_INVALID"),
      SELLING_RESTRICTED: times("SELLING_RESTRICTED"),
      RESTRICTION_OVERRIDE_CODES: times("RESTRICTION_OVERRIDE_CODES"),
      // a body is built with the engine (warningHash, the override constants), never here
      warningHash: times("warningHash"),
      "restriction-warning": times("restriction-warning"),
      "override-constants": times("override-constants"),
    }).toEqual({
      RESTRICTION_WARNING: 1,
      RESTRICTION_OVERRIDE_REASON_INVALID: 0,
      SELLING_RESTRICTED: 1,
      RESTRICTION_OVERRIDE_CODES: 0,
      warningHash: 0,
      "restriction-warning": 0,
      "override-constants": 0,
    });
  });

  it("the owner-only tenant switch is read in the engine and the two edit plans only (D-2026-09-25-banned-items-rules)", () => {
    const readers = walk(SRC)
      .map((f) => ({
        rel: path.relative(SRC, f).split(path.sep).join("/"), // separator-agnostic (a Windows lane runs this)
        code: strip(fs.readFileSync(f, "utf8")),
      }))
      .filter(({ code }) => /\brestrictionsApply\b|\bswitchGated\b/.test(code))
      .map(({ rel }) => rel);
    expect(readers).toEqual([
      "orders/change-request-restrictions.ts",
      "orders/merge-restriction-warning.ts",
      "orders/order-edit-restrictions.ts",
      "selling-restrictions/selling-restrictions.core.ts",
      "selling-restrictions/selling-restrictions.service.ts",
      "selling-restrictions-admin/staff-channel.ts",
    ]);
  });
});
