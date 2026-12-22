jest.mock("../orders.service", () => ({ OrdersService: class OrdersService {} }));
jest.mock("../../invoices/invoices.service", () => ({ InvoicesService: class InvoicesService {} }));

import "reflect-metadata";
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { OperatorPermissionsService } from "../../auth/permissions/operator-permissions.service";
import { PERMISSION_MAP } from "../../auth/permissions/permission-map.pinned";
import { listenOnLoopback } from "../../common/testing/listen-loopback";
import { PrismaService } from "../../prisma/prisma.service";
import { CounterDayCloseController } from "./day-close/day-close.controller";
import { CounterDayCloseService } from "./day-close/day-close.service";
import { CounterDrawerController } from "./drawer/counter-drawer.controller";
import { CounterDrawerService } from "./drawer/counter-drawer.service";
import { CounterParkController } from "./counter-park.controller";
import { CounterParkService } from "./counter-park.service";
import { CounterSaleController } from "./counter-sale.controller";
import { CounterSaleService } from "./counter-sale.service";
import { CounterSaleTodayService } from "./counter-sale-today.service";
import { CounterSaleVoidController } from "./counter-sale-void.controller";
import { CounterSaleVoidService } from "./counter-sale-void.service";
import { PickupCompleteController } from "./pickup-complete.controller";
import { PickupCompleteService } from "./pickup-complete.service";
import { QuickKeysService } from "./quick-keys.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require("supertest");

/**
 * W-2229 (W-1496 T3b): the till's routes name ONE group, COUNTER, from the capability row to the route. Real RolesGuard,
 * Reflector, OperatorPermissionsService and TillPermissionGuard (L-438): only the services and the JWT are stand-ins.
 * The permissions mode is forced per test (the constant stays "shadow"; nothing at runtime changes).
 */

const ID = "00000000-0000-4000-8000-000000000001";
const IDEM = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";

describe("the till routes, with the real guards (W-2229)", () => {
  let app: INestApplication;
  const findFirst = jest.fn();
  const ok = (v: unknown) => jest.fn().mockResolvedValue(v);
  const svc = {
    sale: { ring: ok({ id: ID }), byKey: ok({ id: ID, replayed: true }) },
    today: { today: ok({}) },
    keys: { get: ok({}) },
    park: { park: ok({ id: ID }), list: ok({ data: [] }), resume: ok({}), discard: ok(undefined) },
    pickup: { complete: ok({ id: ID }) },
    close: { state: ok({}), latestClose: ok({}), closeById: ok({}), close: ok({}) },
    drawer: { read: ok({}), record: ok({}), correct: ok({}) },
    voids: { voidSale: ok({ replayed: false }) },
  };
  let warn: jest.SpyInstance;
  let mode: jest.SpyInstance;

  const fakeJwt: CanActivate = {
    canActivate(ctx: ExecutionContext) {
      const req = ctx.switchToHttp().getRequest();
      const role = req.headers["x-role"];
      if (!role) throw new UnauthorizedException();
      req.user = { role, sub: "u-1", tenantId: "t-1" };
      return true;
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        CounterSaleController,
        CounterParkController,
        CounterDrawerController,
        CounterSaleVoidController,
        CounterDayCloseController,
        PickupCompleteController,
      ],
      providers: [
        OperatorPermissionsService,
        { provide: PrismaService, useValue: { user: { findFirst } } },
        { provide: CounterSaleService, useValue: svc.sale },
        { provide: CounterSaleTodayService, useValue: svc.today },
        { provide: QuickKeysService, useValue: svc.keys },
        { provide: CounterParkService, useValue: svc.park },
        { provide: PickupCompleteService, useValue: svc.pickup },
        { provide: CounterDayCloseService, useValue: svc.close },
        { provide: CounterDrawerService, useValue: svc.drawer },
        { provide: CounterSaleVoidService, useValue: svc.voids },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(fakeJwt)
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await listenOnLoopback(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    findFirst.mockReset();
    for (const group of Object.values(svc)) for (const fn of Object.values(group)) fn.mockClear();
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    mode = jest.spyOn(OperatorPermissionsService.prototype, "mode").mockReturnValue("shadow");
  });
  afterEach(() => jest.restoreAllMocks());

  const deny = (groups: string[]) =>
    findFirst.mockResolvedValue({ deniedPermissionGroups: groups, permissionsVersion: 2 });
  const live = () => mode.mockReturnValue("live");
  const call = (verb: "get" | "post" | "patch", path: string, role = "OPERATOR") =>
    request(app.getHttpServer())[verb](path).set("x-role", role).set("Idempotency-Key", IDEM);
  const wouldDeny = () =>
    warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("would-deny"));

  const RING = ["post", "/orders/counter-sale"] as const;
  const PARK = ["post", "/orders/counter-sale/parked"] as const;
  const FLOAT = ["post", "/orders/counter-sale/drawer/opening-float"] as const;
  const VOID = ["post", `/orders/counter-sale/${ID}/void`] as const;
  const COUNTER_ROUTES = [RING, PARK, FLOAT, VOID] as const;

  it("F23: shadow, Selling & orders and Finance denied, Counter held: ring, park, float record and void log no would-deny", async () => {
    deny(["ORDERS", "FINANCE"]);
    for (const [verb, path] of COUNTER_ROUTES) {
      const res = await call(verb, path).send({});
      expect(res.status).toBeLessThan(300);
    }
    expect(wouldDeny()).toEqual([]);
  });

  it("F23: shadow, Selling & orders and Finance denied, Counter held: day-close state logs one line for ORDERS|FINANCE", async () => {
    deny(["ORDERS", "FINANCE"]);
    const res = await call("get", "/orders/counter-sale/day-close");
    expect(res.status).toBe(200);
    const lines = wouldDeny();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("groups=ORDERS|FINANCE");
  });

  it("F23: shadow, Selling & orders and Finance denied, Counter held: pickup-complete passes and logs one line for ORDERS", async () => {
    deny(["ORDERS", "FINANCE"]);
    const res = await call("post", `/orders/${ID}/pickup-complete`).send({});
    expect(res.status).toBe(200);
    const lines = wouldDeny();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("groups=ORDERS ");
    expect(svc.pickup.complete).toHaveBeenCalled();
  });

  it.each(COUNTER_ROUTES)(
    "F24a: mode live, Selling & orders denied, Counter held: %s %s is answered",
    async (verb, path) => {
      live();
      deny(["ORDERS"]);
      const res = await call(verb, path).send({});
      expect(res.status).toBeLessThan(300);
    },
  );

  it("F24b: mode live, Selling & orders and Counter both denied: by-key answers, never 403", async () => {
    live();
    deny(["ORDERS", "COUNTER"]);
    const res = await call("get", "/orders/counter-sale/by-key/k-1");
    expect(res.status).toBe(200);
    expect(res.status).not.toBe(403);
    expect(svc.sale.byKey).toHaveBeenCalled();
  });

  it("F24c (guard): the drawer correct is admin only: OPERATOR 403 by role, TENANT_ADMIN 200, map ADMIN", async () => {
    deny([]);
    const op = await call("patch", "/orders/counter-sale/drawer/opening-float").send({});
    expect(op.status).toBe(403);
    expect(op.body.code).not.toBe("PERMISSION_DENIED");
    const admin = await call(
      "patch",
      "/orders/counter-sale/drawer/opening-float",
      "TENANT_ADMIN",
    ).send({});
    expect(admin.status).toBe(200);
    expect(PERMISSION_MAP["CounterDrawerController.correct"]).toBe("ADMIN");
  });

  it("F24d (guard): Counter denied is 403 naming COUNTER on ring", async () => {
    deny(["COUNTER"]);
    const res = await call(...RING).send({});
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "PERMISSION_DENIED", groups: ["COUNTER"] });
    expect(svc.sale.ring).not.toHaveBeenCalled();
  });

  it("F24e (guard): mode live, Selling & orders denied, Counter held: pickup-complete is 403 naming ORDERS", async () => {
    live();
    deny(["ORDERS"]);
    const res = await call("post", `/orders/${ID}/pickup-complete`).send({});
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "PERMISSION_DENIED", groups: ["ORDERS"] });
    expect(svc.pickup.complete).not.toHaveBeenCalled();
  });

  it("G6: shadow, Selling & orders and Finance held, Counter denied: day-close is 403 naming COUNTER and the service never runs", async () => {
    deny(["COUNTER"]);
    const res = await call("get", "/orders/counter-sale/day-close");
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "PERMISSION_DENIED", groups: ["COUNTER"] });
    expect(svc.close.state).not.toHaveBeenCalled();
  });

  it("G6: Finance only, with Counter held, passes day-close", async () => {
    deny(["ORDERS"]);
    const res = await call("get", "/orders/counter-sale/day-close");
    expect(res.status).toBe(200);
    expect(svc.close.state).toHaveBeenCalled();
  });
});

/**
 * F26 (rule 4): the T9 gap list. Every handler the counter screen, the POS-mode order builder and the pickup hand-over
 * call, with its pinned value. A till-only worker (Counter held, Selling & orders and Finance denied) is refused on the
 * office-gated ones the day access control goes live. Limit, stated plainly (L-305): this pin does not see a NEW web call;
 * T9 re-greps the till's web calls against TILL_CALLS.
 */
const TILL_CALLS: Record<string, string> = {
  "CounterSaleController.today": "COUNTER",
  "CounterSaleController.quickKeysGrid": "COUNTER",
  "CounterSaleController.ring": "COUNTER",
  "CounterSaleController.byKey": "BASE",
  "CounterSaleVoidController.voidSale": "COUNTER",
  "CounterParkController.park": "COUNTER",
  "CounterParkController.list": "COUNTER",
  "CounterParkController.resume": "COUNTER",
  "CounterParkController.discard": "COUNTER",
  "CounterDrawerController.read": "COUNTER",
  "CounterDrawerController.record": "COUNTER",
  "CounterDrawerController.correct": "ADMIN",
  "DraftsController.create": "ORDERS",
  "DraftsController.get": "ORDERS",
  "DraftsController.list": "ORDERS",
  "DraftsController.remove": "ORDERS",
  "DraftsController.update": "ORDERS",
  "OrdersController.getStockAvailability": "ORDERS",
  "OrdersController.create": "ORDERS",
  "OrdersController.changeStatus": "ORDERS|DISPATCH",
  "ReturnsController.quoteInline": "ORDERS",
  "ReturnsController.captureInline": "ORDERS",
  "ReturnsController.approveInline": "ORDERS",
  "ReturnsController.rejectInline": "ORDERS",
  "ReturnsController.refundInline": "ORDERS",
  "ReturnsController.storeCreditInline": "ORDERS",
  "ReturnsController.cancelInline": "ORDERS",
  "InvoicesController.findOne": "FINANCE|ORDERS",
  "InvoicesController.getPdf": "FINANCE|ORDERS",
  "InvoicesController.createFromOrder": "FINANCE|ORDERS",
  "ReceiptController.send": "ORDERS|FINANCE",
  "CounterDayCloseController.state": "ORDERS|FINANCE",
  "CounterDayCloseController.latest": "ORDERS|FINANCE",
  "CounterDayCloseController.byId": "ORDERS|FINANCE",
  "CounterDayCloseController.close": "ORDERS|FINANCE",
  "CounterDayCloseController.reopen": "ORDERS|FINANCE",
  "CounterDayCloseController.report": "ORDERS|FINANCE",
  "PickupCompleteController.complete": "ORDERS",
  "CustomersController.getStatement": "FINANCE|CUSTOMERS",
  "SettingsController.updateSettings": "FINANCE",
};

/** The office-gated handlers a till-only worker meets, each with its owner box question 3 letter ("-": not in the box). */
const T9_TILL_GAP: Record<string, string> = {
  "DraftsController.create": "a",
  "DraftsController.get": "a",
  "DraftsController.list": "a",
  "DraftsController.remove": "a",
  "DraftsController.update": "a",
  "OrdersController.getStockAvailability": "a",
  "OrdersController.create": "h",
  "OrdersController.changeStatus": "h",
  "ReturnsController.quoteInline": "d",
  "ReturnsController.captureInline": "d",
  "ReturnsController.approveInline": "d",
  "ReturnsController.rejectInline": "d",
  "ReturnsController.refundInline": "d",
  "ReturnsController.storeCreditInline": "d",
  "ReturnsController.cancelInline": "d",
  "InvoicesController.findOne": "c",
  "InvoicesController.getPdf": "c",
  "InvoicesController.createFromOrder": "h",
  "ReceiptController.send": "b",
  "CounterDayCloseController.state": "e",
  "CounterDayCloseController.latest": "e",
  "CounterDayCloseController.byId": "e",
  "CounterDayCloseController.close": "e",
  "CounterDayCloseController.reopen": "e",
  "CounterDayCloseController.report": "e",
  "PickupCompleteController.complete": "h",
  "CustomersController.getStatement": "c",
  "SettingsController.updateSettings": "-",
};

describe("F26: the T9 till gap list", () => {
  const isGap = (v: string) => !["COUNTER", "BASE", "UNGUARDED", "ADMIN"].includes(v);

  it("every call on the till list holds the value the pinned map holds (a moved value fails here)", () => {
    for (const [key, value] of Object.entries(TILL_CALLS)) {
      expect({ key, value: PERMISSION_MAP[key] }).toEqual({ key, value });
    }
  });

  it("the gap list equals the office-gated handlers on the till call list", () => {
    const office = Object.entries(TILL_CALLS)
      .filter(([, v]) => isGap(v))
      .map(([k]) => k)
      .sort();
    expect(Object.keys(T9_TILL_GAP).sort()).toEqual(office);
  });

  it("every gap row carries one owner-question letter", () => {
    for (const letter of Object.values(T9_TILL_GAP)) expect(letter).toMatch(/^[a-h-]$/);
  });
});
