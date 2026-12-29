import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { OperatorPermissionGroup, UserRole } from "@prisma/client";
import request from "supertest";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { CreditMemoController } from "./credit-memo.controller";
import { InlineReturnsService } from "./inline-returns.service";

/**
 * B1660 PR-3a (SA Lens ruling 2026-12-04 06:41Z): a credit memo with products writes a Return on an order and moves
 * stock (ORDERS work) and mints credit (FINANCE work), so the memo routes need ORDERS AND FINANCE, not either. This boots
 * the REAL CreditMemoController behind the REAL RolesGuard, with a permission service that answers from a held-groups
 * list in LIVE mode (the shipped service is shadow, which only logs; the all-of rule is what live will enforce).
 */
describe("B1660 PR-3a: the memo routes need ORDERS and FINANCE (all-of), live mode", () => {
  let app: INestApplication;
  let held: OperatorPermissionGroup[];
  let principal: { sub: string; tenantId: string; role: UserRole };
  const inlineReturns = {
    quote: jest.fn(async () => ({ ok: "quote" })),
    capture: jest.fn(async () => ({ ok: "capture" })),
  };

  beforeAll(async () => {
    const permissions = {
      mode: () => "live",
      hasAny: async (_user: unknown, groups: readonly OperatorPermissionGroup[]) =>
        groups.some((g) => held.includes(g)),
      effective: async () => ({ groups: held, version: 1 }),
    };
    const mod = await Test.createTestingModule({
      controllers: [CreditMemoController],
      providers: [
        { provide: InlineReturnsService, useValue: inlineReturns },
        { provide: OperatorPermissionsService, useValue: permissions },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = principal;
          return true;
        },
      })
      .overrideGuard(PlanFlagGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await listenOnLoopback(app);
  });
  afterAll(async () => app.close());

  beforeEach(() => {
    inlineReturns.quote.mockClear();
    inlineReturns.capture.mockClear();
    principal = { sub: "op1", tenantId: "t1", role: UserRole.OPERATOR };
    held = ["ORDERS", "FINANCE"];
  });

  const quoteBody = { customerId: "c1", items: [] };
  const createBody = {
    customerId: "c1",
    orderId: "o1",
    returnKey: "k1",
    items: [{ productId: "p1", boxes: 0, pieces: 1 }],
  };
  const routes: Array<[string, string, object, () => jest.Mock]> = [
    ["POST /credit-memos/quote", "/credit-memos/quote", quoteBody, () => inlineReturns.quote],
    ["POST /credit-memos", "/credit-memos", createBody, () => inlineReturns.capture],
  ];

  it.each(routes)(
    "%s: a Finance-only operator is 403 and the engine is never called",
    async (_n, url, body, spy) => {
      held = ["FINANCE"];
      const res = await request(app.getHttpServer()).post(url).send(body);
      expect([res.status, res.body.code]).toEqual([403, "PERMISSION_DENIED"]);
      expect(spy()).not.toHaveBeenCalled();
    },
  );

  it.each(routes)(
    "%s: an Orders-only operator is 403 and the engine is never called",
    async (_n, url, body, spy) => {
      held = ["ORDERS"];
      const res = await request(app.getHttpServer()).post(url).send(body);
      expect([res.status, res.body.code]).toEqual([403, "PERMISSION_DENIED"]);
      expect(spy()).not.toHaveBeenCalled();
    },
  );

  it.each(routes)("%s: an operator holding both reaches the engine", async (_n, url, body, spy) => {
    const res = await request(app.getHttpServer()).post(url).send(body);
    expect(res.status).toBeLessThan(300);
    expect(spy()).toHaveBeenCalledTimes(1);
  });

  it.each(routes)(
    "%s: a TENANT_ADMIN passes with no permission lookup at all",
    async (_n, url, body, spy) => {
      principal = { sub: "a1", tenantId: "t1", role: UserRole.TENANT_ADMIN };
      held = [];
      const res = await request(app.getHttpServer()).post(url).send(body);
      expect(res.status).toBeLessThan(300);
      expect(spy()).toHaveBeenCalledTimes(1);
    },
  );
});
