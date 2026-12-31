import { ConflictException } from "@nestjs/common";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { from, lastValueFrom } from "rxjs";
import * as ts from "typescript";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { PolicyService } from "../policy/policy.service";
import {
  assertIssuedRaiseCredit,
  assertPlainInvoiceSendCredit,
  issuedEditCreditCheck,
} from "../invoices/invoice-credit-gate";
import { assertBulkRaiseCredit } from "../invoices/price-adjustment-ledger";
import { CreditWatchInterceptor } from "./credit-watch-response";
import { OrdersService } from "./orders.service";
import {
  CREDIT_REFUSED_EDIT_COPY,
  CREDIT_REFUSED_PLACE_COPY,
  CREDIT_SITES,
  type CreditFacts,
  judgeCreditAt,
  judgeCreditPoint,
  resolveCreditMode,
} from "./credit-sites";

/**
 * W-1963 C1b: ONE site table and ONE judge for every place that takes credit or lets goods leave. The mode is the policy
 * `credit.limitMode`, read by `resolveCreditMode`; the limit figure is the one existing guard over `loadCreditExposure`.
 * A real PolicyService reads rows the spec puts into the store; the customer's limit is 100.00 and 60.00 is counted.
 */

const TENANT = "tenant-1";
const CUSTOMER = "cust-1";
const OVER = 40.01; // 60.00 counted + 40.01 > 100.00
const OPERATOR = { role: "OPERATOR" };

const TAKE_SITES = [
  "order.create",
  "order.promote",
  "invoice.issue",
  "order.edit",
  "order.atDoorChange",
  "invoice.raise",
] as const;
const EDIT_SITES = ["order.edit", "order.atDoorChange", "invoice.raise"] as const;

type Stored = "off" | "watch" | "block" | undefined;

function build(stored?: Stored) {
  const policyRows =
    stored === undefined
      ? []
      : [
          {
            id: "p1",
            key: "credit.limitMode",
            scopeType: "TENANT",
            scopeId: null,
            value: stored,
            createdAt: new Date(0),
          },
        ];
  const db = {
    customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: 100 }) },
    invoice: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { total: 60, status: "SENT", orderId: null, order: null, payments: [] },
        ]),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
  };
  const prisma = {
    getTenantId: jest.fn().mockReturnValue(TENANT),
    forTenant: jest.fn(() => db),
    policyValue: { findMany: jest.fn().mockResolvedValue(policyRows) },
  };
  return {
    db,
    prisma,
    policies: new PolicyService(prisma as never),
    entitlements: { hasFlag: jest.fn().mockResolvedValue(true) },
    logger: { error: jest.fn(), warn: jest.fn() },
  };
}
type Built = ReturnType<typeof build>;

const facts = (over: Partial<{ principal: unknown; projectedTotal: number }> = {}) => ({
  customerId: CUSTOMER,
  excludeOrderId: "order-1",
  projectedTotal: OVER,
  principal: OPERATOR,
  ...over,
});

async function judge(d: Built, site: string, f: ReturnType<typeof facts> = facts()) {
  const check = await resolveCreditMode(d as never, TENANT);
  return judgeCreditAt(site as never, { db: d.db, check, logger: d.logger }, f as never);
}

const refusalOf = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ConflictException);
  return (e as ConflictException).getResponse() as Record<string, unknown>;
};

describe("credit sites (W-1963 C1b)", () => {
  it("off: an over-limit order edit, at-door change and invoice raise are saved", async () => {
    const d = build("off");
    await expect(judge(d, "order.edit")).resolves.toBe("allow");
    await expect(judge(d, "order.atDoorChange")).resolves.toBe("allow");
    // The invoice raise goes through the real invoice gate: the check is resolved off-transaction, then judged in it.
    const check = await issuedEditCreditCheck(() => d as never, "ISSUED");
    const plain = { customerId: CUSTOMER, orderId: null, total: 100 };
    await expect(assertIssuedRaiseCredit(d.db, plain, check, 100 + OVER)).resolves.toBeUndefined();
    expect(d.db.invoice.findMany).not.toHaveBeenCalled(); // off means off: nothing is derived
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it("watch: no take site refuses", async () => {
    for (const site of TAKE_SITES) {
      const d = build("watch");
      await expect(judge(d, site)).resolves.toBe("watch");
      expect(d.logger.warn).toHaveBeenCalledTimes(1);
      expect(String(d.logger.warn.mock.calls[0][0])).toContain("over the limit at");
    }
    // The invoice raise through the real gate saves too.
    const d = build("watch");
    const check = await issuedEditCreditCheck(() => d as never, "ISSUED");
    const plain = { customerId: CUSTOMER, orderId: null, total: 100 };
    await expect(assertIssuedRaiseCredit(d.db, plain, check, 100 + OVER)).resolves.toBeUndefined();
  });

  it("watch, a preview (a read-only look): the verdict is watch and nothing is logged", async () => {
    const d = build("watch");
    await expect(
      judge(d, "invoice.raise", facts({ preview: true } as never) as never),
    ).resolves.toBe("watch");
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it("block: every take site that exists at this slice refuses", async () => {
    for (const site of TAKE_SITES) {
      const d = build("block");
      const body = await refusalOf(judge(d, site));
      expect(body).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", limit: 100, exposure: 100.01 });
    }
    // A new order, through the point entry the services use, is refused too.
    const d = build("block");
    const point = judgeCreditPoint("order.create", d as never, {
      tenantId: TENANT,
      customerId: CUSTOMER,
      projectedTotal: OVER,
      principal: OPERATOR,
    });
    expect((await refusalOf(point)).code).toBe("CREDIT_LIMIT_EXCEEDED");
    // Goods leaving are never held: a block on a dispatch goes out, and it is recorded (C2, Q3: was "allow" with no record).
    await expect(judge(build("block"), "order.dispatch")).resolves.toBe("watch");
    await expect(judge(build("block"), "counter.handover")).resolves.toBe("watch");
  });

  it("unset: today's behaviour holds at every site", async () => {
    // The edit sites still refuse an over-limit edit, whatever the mode store says (nothing stored = today).
    for (const site of EDIT_SITES) {
      const body = await refusalOf(judge(build(), site));
      expect(body.code).toBe("CREDIT_LIMIT_EXCEEDED");
    }
    const edit = build();
    const check = await issuedEditCreditCheck(() => edit as never, "ISSUED");
    const plain = { customerId: CUSTOMER, orderId: null, total: 100 };
    // (no request role here, so the refusal is the figure-less one)
    expect((await refusalOf(assertIssuedRaiseCredit(edit.db, plain, check, 100 + OVER))).code).toBe(
      "CREDIT_LIMIT_REFUSED",
    );
    // A new order, a draft promotion and a plain invoice's issue are not judged: nothing else is read.
    for (const site of ["order.create", "order.promote", "invoice.issue"] as const) {
      const d = build();
      await expect(
        judgeCreditPoint(site, d as never, {
          tenantId: TENANT,
          customerId: CUSTOMER,
          projectedTotal: 1_000_000,
          principal: OPERATOR,
        }),
      ).resolves.toBe("allow");
      expect(d.db.customer.findFirst).not.toHaveBeenCalled();
      expect(d.db.invoice.findMany).not.toHaveBeenCalled();
      expect(d.logger.warn).not.toHaveBeenCalled();
    }
    // A dispatch reads the mode (C2: to know whether to record) and, unset, derives nothing and returns allow.
    const dispatch = build();
    await expect(
      judgeCreditPoint("order.dispatch", dispatch as never, {
        tenantId: TENANT,
        customerId: CUSTOMER,
        projectedTotal: 1_000_000,
      }),
    ).resolves.toBe("allow");
    expect(dispatch.db.customer.findFirst).not.toHaveBeenCalled();
  });

  describe("W-2801: a refusal is judged on `refusalTotal`", () => {
    // 60 is counted already, the limit is 100: the edit's 50 doesn't fit, 40 does.
    const edit = (d: Built, lower: number, onWatch?: jest.Mock) => {
      const refusalTotal = jest.fn(async () => lower);
      const run = async () => {
        const check = await resolveCreditMode(d as never, TENANT);
        const ctx = { db: d.db, check, logger: d.logger, onWatch };
        return judgeCreditAt(
          "order.edit",
          ctx as never,
          { ...facts({ projectedTotal: 50 }), refusalTotal } as never,
        );
      };
      return { refusalTotal, run };
    };

    it.each([undefined, "block"] as const)(
      "mode %s: a lower total that fits is saved, the hit says the full one; one that doesn't is refused at its own",
      async (mode) => {
        const onWatch = jest.fn();
        await expect(edit(build(mode), 40, onWatch).run()).resolves.toBe("watch");
        expect(onWatch).toHaveBeenCalledWith(
          expect.objectContaining({ site: "order.edit", limit: 100, counted: 110 }),
        );
        const over = await refusalOf(edit(build(mode), 40.01, onWatch).run());
        expect(over).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", exposure: 100.01 });
        expect(onWatch).toHaveBeenCalledTimes(1);
      },
    );

    it.each(["watch", "off"] as const)(
      "mode %s acts as before and never reads it",
      async (mode) => {
        const { run, refusalTotal } = edit(build(mode), 0);
        await expect(run()).resolves.toBe(mode === "off" ? "allow" : "watch");
        expect(refusalTotal).not.toHaveBeenCalled();
      },
    );

    it("saved past the limit answers with no `credit` block: no new message", async () => {
      const seen = async (mode?: "watch") => {
        const next = {
          handle: () =>
            from(
              edit(build(mode), 0, jest.fn())
                .run()
                .then(() => ({})),
            ),
        };
        return lastValueFrom(new CreditWatchInterceptor().intercept({} as never, next));
      };
      expect(await seen()).toEqual({});
      expect(await seen("watch")).toHaveProperty("credit"); // control: watch still answers
    });
  });

  describe("W-2907: an edit that doesn't raise the order's stored total is never refused", () => {
    // 60 is counted already, the limit is 100: an edited total of 50 doesn't fit.
    const edit = async (d: Built, site: string, storedTotal: CreditFacts["storedTotal"]) => {
      const check = await resolveCreditMode(d as never, TENANT);
      const onWatch = jest.fn();
      const ctx = { db: d.db, check, logger: d.logger, onWatch };
      const verdict = judgeCreditAt(
        site as never,
        ctx as never,
        { ...facts({ projectedTotal: 50 }), storedTotal } as never,
      );
      return { verdict, onWatch };
    };

    describe.each(["order.edit", "order.atDoorChange"])("%s", (site) => {
      it.each([undefined, "block"] as const)(
        "mode %s: the same or a lower total is saved and handed on; a cent more, or none read, is refused",
        async (mode) => {
          for (const stored of [50, 80]) {
            const { verdict, onWatch } = await edit(build(mode), site, stored);
            await expect(verdict).resolves.toBe("watch");
            expect(onWatch).toHaveBeenCalledWith(expect.objectContaining({ site, counted: 110 }));
          }
          for (const stored of [49.99, undefined, Number.NaN]) {
            const { verdict } = await edit(build(mode), site, stored);
            expect(await refusalOf(verdict)).toMatchObject({ exposure: 110 });
          }
          const cut = await edit(build(mode), site, async () => 50); // read only when it is needed
          await expect(cut.verdict).resolves.toBe("watch");
          const raise = await edit(build(mode), site, async () => 49.99);
          expect(await refusalOf(raise.verdict)).toMatchObject({ exposure: 110 });
        },
      );
    });
  });

  it("a stored mode on a business whose check does not apply is not judged", async () => {
    const original = process.env.PLAN_FLAG_ENFORCEMENT;
    process.env.PLAN_FLAG_ENFORCEMENT = "on";
    try {
      const d = build("block");
      d.entitlements.hasFlag.mockResolvedValue(false);
      await expect(judge(d, "order.edit")).resolves.toBe("allow");
      expect(d.db.customer.findFirst).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.PLAN_FLAG_ENFORCEMENT;
      else process.env.PLAN_FLAG_ENFORCEMENT = original;
    }
  });

  describe("census", () => {
    const SRC = join(__dirname, "..");
    const GUARD_FNS = new Set([
      "assertWithinCreditLimit",
      "assertCreditAtEnforcementPoint",
      "creditEnforcementMode",
    ]);
    const HOME = new Set(["orders/credit-sites.ts", "orders/credit-limit-guard.ts"]);

    function sources(dir: string, out: string[] = []): string[] {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) sources(full, out);
        else if (/\.ts$/.test(name) && !/\.(spec|test)\.ts$/.test(name)) out.push(full);
      }
      return out;
    }

    function calls(file: string) {
      const sf = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const found: { name: string; args: readonly ts.Expression[] }[] = [];
      const walk = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const callee = n.expression;
          const name = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee)
              ? callee.name.text
              : "";
          found.push({ name, args: n.arguments });
        }
        ts.forEachChild(n, walk);
      };
      walk(sf);
      return found;
    }

    it("no guard call outside credit-sites.ts and credit-limit-guard.ts, and a caller with no site name is refused", async () => {
      const stray: string[] = [];
      const unnamed: string[] = [];
      for (const file of sources(SRC)) {
        const rel = relative(SRC, file).split("\\").join("/");
        for (const c of calls(file)) {
          if (GUARD_FNS.has(c.name) && !HOME.has(rel)) stray.push(`${rel}: ${c.name}`);
          if (
            (c.name === "judgeCreditAt" || c.name === "judgeCreditPoint") &&
            rel !== "orders/credit-sites.ts"
          ) {
            const first = c.args[0];
            const literal = first && ts.isStringLiteralLike(first) ? first.text : null;
            if (literal !== null && !(literal in CREDIT_SITES)) unnamed.push(`${rel}: ${literal}`);
            if (!first) unnamed.push(`${rel}: no site`);
          }
        }
      }
      expect(stray).toEqual([]);
      expect(unnamed).toEqual([]);

      // And at runtime: no site name, or one the table does not know, is refused and nothing is read.
      for (const site of [undefined, "", "order.unknown"]) {
        const d = build("watch");
        await expect(judge(d, site as never)).rejects.toThrow(/credit site/i);
        expect(d.db.customer.findFirst).not.toHaveBeenCalled();
      }
      await expect(
        judgeCreditPoint(undefined as never, build("watch") as never, {
          tenantId: TENANT,
          customerId: CUSTOMER,
          projectedTotal: OVER,
        }),
      ).rejects.toThrow(/credit site/i);
    });

    it("every site in the table is named once and carries a kind", () => {
      for (const [name, row] of Object.entries(CREDIT_SITES)) {
        expect(name).toMatch(/^[a-z]+\.[A-Za-z]+$/);
        expect(["take", "leave", "correction", "after"]).toContain(row.kind);
      }
    });
  });

  describe("figures to office staff only", () => {
    const refused = (principal: unknown) =>
      judge(build("block"), "order.edit", facts({ principal }) as never);

    it("a CUSTOMER principal's refused edit carries no limit and no counted figure", async () => {
      const body = await refusalOf(refused({ role: "CUSTOMER" }));
      expect(body.code).toBe("CREDIT_LIMIT_REFUSED");
      expect(body).not.toHaveProperty("limit");
      expect(body).not.toHaveProperty("exposure");
      expect(JSON.stringify(body)).not.toMatch(/\d/); // no number anywhere in the body
    });

    it("a DRIVER principal's refusal carries no limit and no counted figure", async () => {
      const body = await refusalOf(refused({ role: "DRIVER" }));
      expect(body.code).toBe("CREDIT_LIMIT_REFUSED");
      expect(body).not.toHaveProperty("limit");
      expect(body).not.toHaveProperty("exposure");
      expect(JSON.stringify(body)).not.toMatch(/\d/);
    });

    it("a buyer-portal principal and an unknown caller get no figures either", async () => {
      for (const principal of [{ type: "BUYER" }, { role: "SOMETHING_NEW" }, {}]) {
        const body = await refusalOf(refused(principal));
        expect(JSON.stringify(body)).not.toMatch(/\d/);
      }
    });

    it("office staff keep the figures (operator, tenant admin, super admin)", async () => {
      for (const role of ["OPERATOR", "TENANT_ADMIN", "SUPER_ADMIN"]) {
        const body = await refusalOf(refused({ role }));
        expect(body).toMatchObject({ limit: 100, exposure: 100.01 });
      }
    });

    it("with no principal passed, the signed-in request's role decides", async () => {
      const asRole = (role: string) =>
        runWithImpersonation(
          null,
          () => judge(build("block"), "order.edit", facts({ principal: undefined }) as never),
          "u1",
          role,
        );
      expect(JSON.stringify(await refusalOf(asRole("CUSTOMER")))).not.toMatch(/\d/);
      expect(JSON.stringify(await refusalOf(asRole("DRIVER")))).not.toMatch(/\d/);
      expect(await refusalOf(asRole("OPERATOR"))).toMatchObject({ limit: 100 });
      // No request context at all (a cron): generic.
      expect(
        JSON.stringify(
          await refusalOf(
            judge(build("block"), "order.edit", facts({ principal: undefined }) as never),
          ),
        ),
      ).not.toMatch(/\d/);
    });

    // Every refusal class, driven through its real entry point (no principal passed: the request's role decides).
    const CLASSES: Array<[string, (d: Built) => Promise<unknown>, string]> = [
      [
        "create",
        (d) =>
          judgeCreditPoint("order.create", d as never, {
            tenantId: TENANT,
            customerId: CUSTOMER,
            projectedTotal: OVER,
          }),
        CREDIT_REFUSED_PLACE_COPY,
      ],
      [
        "edit",
        async (d) =>
          judgeCreditAt(
            "order.edit",
            { db: d.db, check: await resolveCreditMode(d as never, TENANT), logger: d.logger },
            { customerId: CUSTOMER, excludeOrderId: "order-1", projectedTotal: OVER },
          ),
        CREDIT_REFUSED_EDIT_COPY,
      ],
      [
        "at-door",
        async (d) =>
          judgeCreditAt(
            "order.atDoorChange",
            { db: d.db, check: await resolveCreditMode(d as never, TENANT), logger: d.logger },
            { customerId: CUSTOMER, excludeOrderId: "order-1", projectedTotal: OVER },
          ),
        CREDIT_REFUSED_EDIT_COPY,
      ],
      [
        "change-request",
        (d) =>
          OrdersService.prototype.assertCreditForProjectedOrder.call(
            {
              prisma: d.prisma,
              logger: d.logger,
              resolveCreditMode: () => resolveCreditMode(d as never, TENANT),
            },
            CUSTOMER,
            "order-1",
            OVER,
          ),
        CREDIT_REFUSED_EDIT_COPY,
      ],
      [
        "raise",
        async (d) =>
          assertIssuedRaiseCredit(
            d.db,
            { customerId: CUSTOMER, orderId: null, total: 100 },
            await issuedEditCreditCheck(() => d as never, "ISSUED"),
            100 + OVER,
          ),
        CREDIT_REFUSED_EDIT_COPY,
      ],
      [
        "plain issue",
        (d) => {
          // The draft being sent: a balance of OVER, on top of the 60.00 already counted.
          d.db.invoice = {
            ...d.db.invoice,
            findFirst: jest
              .fn()
              .mockResolvedValue({ customerId: CUSTOMER, total: OVER, payments: [] }),
          } as never;
          return assertPlainInvoiceSendCredit(d as never, {
            id: "inv-draft",
            status: "DRAFT",
            orderId: null,
          });
        },
        CREDIT_REFUSED_PLACE_COPY,
      ],
      [
        "bulk price adjustment",
        async (d) =>
          assertBulkRaiseCredit(
            d.db,
            [
              {
                inv: {
                  id: "inv-1",
                  customerId: CUSTOMER,
                  orderId: null,
                  status: "SENT",
                  total: 100,
                },
              },
            ],
            new Map([["inv-1", 100 + OVER]]),
            await issuedEditCreditCheck(() => d as never, "ISSUED"),
          ),
        CREDIT_REFUSED_EDIT_COPY,
      ],
    ];
    // The structured `action` each class's refusal carries (an edit site reads "edit"): the web picks its sentence by it.
    const REFUSED_ACTION: Record<string, string> = {
      create: "order",
      edit: "edit",
      "at-door": "edit",
      "change-request": "edit",
      raise: "edit",
      "plain issue": "invoice",
      "bulk price adjustment": "edit",
    };
    const asRequest = <T>(role: string | null, fn: () => Promise<T>) =>
      role ? runWithImpersonation(null, fn, "u1", role) : fn();

    describe.each([
      ["no request role", null],
      ["a CUSTOMER", "CUSTOMER"],
      ["a DRIVER", "DRIVER"],
    ])("a refusal read by %s", (_label, role) => {
      it.each(CLASSES)(
        "%s: the 409 carries no figures and one generic sentence",
        async (className, drive, copy) => {
          const body = await refusalOf(asRequest(role, () => drive(build("block"))));
          expect(body).toEqual({
            code: "CREDIT_LIMIT_REFUSED",
            message: expect.any(String),
            action: REFUSED_ACTION[className],
          });
          expect(body.message).toBe(copy);
          expect(JSON.stringify(body)).not.toMatch(/\d/);
        },
      );
    });

    it.each(CLASSES)(
      "%s: office staff read the same refusal with its figures (control)",
      async (_n, drive) => {
        const body = await refusalOf(asRequest("OPERATOR", () => drive(build("block"))));
        expect(body).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", limit: 100, exposure: 100.01 });
      },
    );
  });
});
