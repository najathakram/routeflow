// OrdersService / InvoicesService pull ESM-only modules Jest's CommonJS parser cannot load: mocks at the boundary.
// SA-909: the claim row's atomic jsonb writes, on the spec's in-memory claims (the real SQL: the DB spec)
jest.mock(
  "./pickup-complete-claim",
  () => require("../../testing/pickup-claim-mock").pickupClaimMock,
);
jest.mock("../orders.service", () => ({ OrdersService: class OrdersService {} }));
jest.mock("../../invoices/invoices.service", () => ({ InvoicesService: class InvoicesService {} }));
jest.mock("../order-status-invoicing", () => ({ settleOrderInvoice: jest.fn() }));
jest.mock("../../credit-notes/auto-apply-candidates", () => ({
  ...jest.requireActual("../../credit-notes/auto-apply-candidates"),
  creditAutoApplyOnSend: async () => false,
}));
const mockLock = { tenderNotAcquired: false, calls: 0 };
jest.mock("../../common/db-locks", () => ({
  ...jest.requireActual("../../common/db-locks"),
  withAdvisoryLock: async (opts: any, fn: () => Promise<unknown>) => {
    mockLock.calls += 1;
    const isTender = opts.sharedAlso !== undefined; // the claim section takes no shared close lock
    if (isTender && mockLock.tenderNotAcquired) return { acquired: false };
    return { acquired: true, value: await fn() };
  },
}));

import { BadRequestException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PickupCompleteService } from "./pickup-complete.service";
import { OrdersService } from "../orders.service";
import { InvoicesService } from "../../invoices/invoices.service";
import { PrismaService } from "../../prisma/prisma.service";
import { createMockPrisma } from "../../testing/prisma-mock";
import { FULFILMENT_CAPABILITY_READER } from "./fulfilment-capability-reader";
import { UNSET_FULFILMENT_CAPABILITIES } from "@routeflow/types";
import { API_ERROR_CODES } from "../../common/api-error-codes";

/**
 * I-120 "Complete at counter" (SA-861): the hand-over engine widened to any not-yet-delivered order, on the mocked
 * collaborators of pickup-complete.service.spec.ts. Red on master (PICKUP_ONLY / PICKUP_NOT_READY / no silent option /
 * no completion email), green after. The money and message paths also run on real Postgres
 * (pickup-complete.complete-at-counter.db.spec.ts).
 */
const staff = { sub: "op-1", role: "OPERATOR", tenantId: "t-1" } as never;
const T_DELIVERED = 1000;
const STORE_PICKUP = {
  ...UNSET_FULFILMENT_CAPABILITIES,
  methods: ["ROUTE", "SHIP", "PICKUP"] as never,
};

describe("PickupCompleteService.complete: Complete at counter (I-120, SA-861)", () => {
  let service: PickupCompleteService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let order: any;
  let invoices: any[];
  let claims: any[];
  let capability: any;
  const calls: string[] = [];
  const orders = {
    // W-774: the restriction pre-judge reads the order's lines (none here) through the orders service's prisma
    get prisma() {
      return prisma;
    },
    staffSellable: jest.fn(async () => undefined),
    assertDeliveryCreditGate: jest.fn(async () => undefined), // SA-905: the pre-judge
    changeStatus: jest.fn(),
    updateFulfillPath: jest.fn(),
  };
  const inv = {
    send: jest.fn(),
    recordPayment: jest.fn(),
    sendCompletionEmail: jest.fn(),
  };
  const orderRow = (status: string, over: object = {}) => ({
    id: "ord-1",
    orderNumber: "ORD-1",
    status,
    fulfillPath: "PICKUP",
    deliveredAt: status === "DELIVERED" ? new Date(T_DELIVERED) : null,
    customerId: "cust-1",
    customer: { isWalkIn: false },
    shippedAt: null,
    ...over,
  });
  const cash = { payment: { method: "CASH", amount: 50 } } as never;
  const run = (body: unknown = cash, key = "key-1") =>
    service.complete("ord-1", body as never, staff, key);
  const errorOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as any;
    }
    throw new Error("expected a rejection");
  };

  beforeEach(async () => {
    calls.length = 0;
    claims = [];
    require("../../testing/pickup-claim-mock").mockClaimStore.rows = claims;
    require("../../testing/pickup-claim-mock").mockClaimStore.recorded = false;
    mockLock.tenderNotAcquired = false;
    capability = STORE_PICKUP;
    prisma = createMockPrisma();
    order = orderRow("OUT_FOR_DELIVERY");
    invoices = [{ id: "inv-1", total: 50, status: "DRAFT", createdAt: new Date(1), payments: [] }];
    orders.changeStatus
      .mockReset()
      .mockImplementation(async (_id: string, dto: any, _u: any, opts: any) => {
        calls.push(`changeStatus:${dto.status}:${opts?.silent === true ? "silent" : "loud"}`);
        order = {
          ...order,
          status: dto.status,
          ...(dto.status === "DELIVERED" ? { deliveredAt: new Date(T_DELIVERED) } : {}),
        };
        return order;
      });
    orders.updateFulfillPath.mockReset().mockImplementation(async (_id: string, dto: any) => {
      calls.push(`updateFulfillPath:${dto.fulfillPath}`);
      order = { ...order, fulfillPath: dto.fulfillPath };
      return order;
    });
    inv.send.mockReset().mockImplementation(async (id: string, opts: any) => {
      calls.push(`send:${opts?.suppressNotify === true ? "quiet" : "notify"}`);
      invoices.find((i) => i.id === id).status = "SENT";
      return { id };
    });
    inv.recordPayment.mockReset().mockImplementation(async (invoiceId: string, dto: any) => {
      calls.push("recordPayment");
      invoices
        .find((i) => i.id === invoiceId)
        .payments.push({
          id: `p-${calls.length}`,
          amount: dto.amount,
          method: dto.method,
          status: "PAID",
          createdAt: new Date(T_DELIVERED + 10),
        });
      return { id: invoiceId };
    });
    inv.sendCompletionEmail.mockReset().mockImplementation(async () => {
      calls.push("completionEmail");
      return { delivered: true };
    });
    prisma.order.findFirst.mockImplementation(async () => order);
    prisma.auditLog.findFirst.mockImplementation(async () => claims[0] ?? null);
    prisma.auditLog.create.mockImplementation(async ({ data }: any) => {
      claims.push({ id: "claim-1", ...data });
      return claims[0];
    });
    prisma.auditLog.update.mockImplementation(async ({ data }: any) => {
      claims[0] = { ...claims[0], ...data };
      return claims[0];
    });
    prisma.creditNote.findMany.mockResolvedValue([]);
    prisma.invoice.findMany.mockImplementation(async () =>
      invoices.map((i) => ({ ...i, payments: [...i.payments], invoiceNumber: `N-${i.id}` })),
    );

    const mod = await Test.createTestingModule({
      providers: [
        PickupCompleteService,
        { provide: OrdersService, useValue: orders },
        { provide: InvoicesService, useValue: inv },
        { provide: PrismaService, useValue: prisma },
        { provide: FULFILMENT_CAPABILITY_READER, useValue: { get: async () => capability } },
      ],
    }).compile();
    service = mod.get(PickupCompleteService);
  });

  it("R1 a PENDING ROUTE order: Store pickup first, then CONFIRMED and DELIVERED (both silent), a quiet send, the tender, ONE completion email", async () => {
    order = orderRow("PENDING", { fulfillPath: "ROUTE" });
    const res: any = await run();
    expect(calls).toEqual([
      "updateFulfillPath:PICKUP",
      "changeStatus:CONFIRMED:silent",
      "changeStatus:DELIVERED:silent",
      "send:quiet",
      "recordPayment",
      "completionEmail",
    ]);
    expect(inv.sendCompletionEmail).toHaveBeenCalledWith("ord-1", ["inv-1"], "op-1");
    expect(res.emailed).toBe(true);
  });

  it("R1 the DELIVERED step nets the till tender at the credit gate (creditPaidNow), the S1 rule", async () => {
    order = orderRow("CONFIRMED", { fulfillPath: "ROUTE" });
    await run();
    const delivered = orders.changeStatus.mock.calls.find((c) => c[1].status === "DELIVERED");
    expect(typeof delivered[3].creditPaidNow).toBe("function");
    expect(delivered[3].creditPaidNow(50)).toBe(50); // cash for the full balance: all of it is paid now
  });

  it("R2 a CONFIRMED SHIP order not shipped: Store pickup, then DELIVERED (silent), one completion email", async () => {
    order = orderRow("CONFIRMED", { fulfillPath: "SHIP" });
    await run();
    expect(calls).toEqual([
      "updateFulfillPath:PICKUP",
      "changeStatus:DELIVERED:silent",
      "send:quiet",
      "recordPayment",
      "completionEmail",
    ]);
  });

  it("R3 a PICKUP order OUT_FOR_DELIVERY ('ready'): no path switch, DELIVERED silent, a quiet send, one email", async () => {
    await run();
    expect(calls).toEqual([
      "changeStatus:DELIVERED:silent",
      "send:quiet",
      "recordPayment",
      "completionEmail",
    ]);
  });

  it("R4 a walk-in gets no email", async () => {
    order = orderRow("OUT_FOR_DELIVERY", { customer: { isWalkIn: true } });
    const res: any = await run();
    expect(inv.sendCompletionEmail).not.toHaveBeenCalled();
    expect(res.emailed ?? false).toBe(false);
  });

  it("R5 a replay with the same key after the email went: no second email, no second tender, alreadyPickedUp", async () => {
    await run();
    expect(claims[0].meta.completionEmailedFor).toBeTruthy(); // SA-909: per completion (its deliveredAt)
    const res: any = await run();
    expect(inv.sendCompletionEmail).toHaveBeenCalledTimes(1);
    expect(inv.recordPayment).toHaveBeenCalledTimes(1);
    expect(res.alreadyPickedUp).toBe(true);
  });

  // W-774 (#3707 P2, mutant M4): a REPLAY of a finished hand-over never re-judges the restriction, so a restriction added
  // after the hand-over cannot turn the stored outcome into a second 409 (the dialog would answer it AND the global toast).
  it("R5b a replay of a DELIVERED order skips the restriction pre-judge: the stored outcome, no SELLING_RESTRICTED", async () => {
    order = orderRow("DELIVERED", { fulfillPath: "ROUTE" });
    (prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ id: "l-1", productId: "p-1" }]);
    orders.staffSellable.mockRejectedValue(
      Object.assign(new Error("restricted"), {
        getStatus: () => 409,
        getResponse: () => ({ code: "SELLING_RESTRICTED" }),
      }),
    );
    try {
      const res: any = await run();
      expect(orders.staffSellable).not.toHaveBeenCalled();
      expect(res.alreadyPickedUp).toBe(true);
    } finally {
      orders.staffSellable.mockReset().mockResolvedValue(undefined);
    }
  });

  it("R6 a tender lock not taken (paymentRecorded false): no email; the retry records the payment and emails once", async () => {
    mockLock.tenderNotAcquired = true;
    const first: any = await run();
    expect(first.paymentRecorded).toBe(false);
    expect(inv.sendCompletionEmail).not.toHaveBeenCalled();
    mockLock.tenderNotAcquired = false;
    await run();
    expect(inv.recordPayment).toHaveBeenCalledTimes(1);
    expect(inv.sendCompletionEmail).toHaveBeenCalledTimes(1);
  });

  it("R7 the path switch refuses (selling restrictions at the store's state): nothing else is written", async () => {
    order = orderRow("CONFIRMED", { fulfillPath: "ROUTE" });
    orders.updateFulfillPath.mockRejectedValueOnce(
      Object.assign(new Error("restricted"), {
        getStatus: () => 409,
        getResponse: () => ({ code: "SELLING_RESTRICTED" }),
      }),
    );
    const e = await errorOf(run());
    expect(e.getStatus()).toBe(409);
    expect(orders.changeStatus).not.toHaveBeenCalled();
    expect(inv.send).not.toHaveBeenCalled();
    expect(inv.recordPayment).not.toHaveBeenCalled();
    expect(inv.sendCompletionEmail).not.toHaveBeenCalled();
  });

  it("R12 a ROUTE order still linked to a finished run goes through the switch (which releases the link) and completes", async () => {
    order = orderRow("CONFIRMED", { fulfillPath: "ROUTE", routeRunId: "run-done" });
    await run();
    expect(calls[0]).toBe("updateFulfillPath:PICKUP");
    expect(calls).toContain("completionEmail");
  });

  it("R12 (SA-872) the switch answers ORDER_RUN_LINK_CHANGED: that coded refusal, and NOTHING is written", async () => {
    order = orderRow("CONFIRMED", { fulfillPath: "ROUTE", routeRunId: "run-done" });
    orders.updateFulfillPath.mockRejectedValueOnce(
      Object.assign(new Error("changed"), {
        getStatus: () => 409,
        getResponse: () => ({ code: "ORDER_RUN_LINK_CHANGED" }),
      }),
    );
    const e = await errorOf(run());
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse().code).toBe("ORDER_RUN_LINK_CHANGED");
    expect(orders.changeStatus).not.toHaveBeenCalled();
    expect(inv.send).not.toHaveBeenCalled();
    expect(inv.recordPayment).not.toHaveBeenCalled();
    expect(inv.sendCompletionEmail).not.toHaveBeenCalled();
  });

  it("R11 a tenant with no store pickup (no PICKUP method, counter off) is refused before any write", async () => {
    capability = UNSET_FULFILMENT_CAPABILITIES;
    const e = await errorOf(run());
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse().code).toBe("COUNTER_COMPLETE_UNAVAILABLE");
    expect(calls).toEqual([]);
  });

  it.each(["DRAFT", "PARTIALLY_DELIVERED", "CANCELLED"])(
    "a %s order stays refused (PICKUP_NOT_READY), any path",
    async (status) => {
      order = orderRow(status, { fulfillPath: "ROUTE" });
      const e = await errorOf(run());
      expect(e.getResponse().code).toBe("PICKUP_NOT_READY");
      expect(calls).toEqual([]);
    },
  );

  // SA-861 R8/R9, owner 7a 2026-10-23 (D-2026-10-23-counter-complete-and-real-money): Q1 = A, Q2 = A. Each refusal is
  // judged from the row and the request BEFORE any write.
  it("R9 (Q2 = A) a SHIP order already shipped with the carrier is refused: B1372 K4.2: the 409 names the next step", async () => {
    order = orderRow("CONFIRMED", { fulfillPath: "SHIP", shippedAt: new Date(500) });
    const e = await errorOf(run());
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse()).toMatchObject({
      code: "COUNTER_COMPLETE_SHIPPED",
      message:
        "This order is with the carrier. To hand it over here, first Unmark shipped, then switch it to Store pickup.",
    });
    expect(calls).toEqual([]);
  });

  const onRun = (runStatus: string, stopStatus: string) => ({
    fulfillPath: "ROUTE",
    routeRunId: "run-1",
    routeRunStopId: "stop-1",
    routeRun: { status: runStatus, driver: { contactName: "Sam" } },
    routeRunStop: { status: stopStatus },
  });

  it.each(["SCHEDULED", "IN_PROGRESS"])(
    "R8 (Q1 = A) on a %s run, the stop not started, with NO confirm: 409 naming the driver, nothing written",
    async (runStatus) => {
      order = orderRow("CONFIRMED", onRun(runStatus, "PENDING"));
      const e = await errorOf(run());
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({
        code: "COUNTER_COMPLETE_ON_RUN",
        driverName: "Sam",
        runId: "run-1",
      });
      expect(calls).toEqual([]);
    },
  );

  it.each(["IN_PROGRESS", "COMPLETED"])(
    "R8 (Q1 = A) the driver has started that stop (%s): refused even WITH the confirm, nothing written",
    async (stopStatus) => {
      order = orderRow("CONFIRMED", onRun("IN_PROGRESS", stopStatus));
      const e = await errorOf(run({ ...(cash as object), takeOffRun: true }));
      expect(e.getStatus()).toBe(409);
      expect(e.getResponse()).toMatchObject({
        code: "COUNTER_COMPLETE_STOP_STARTED",
        message: "The driver has started this stop. Finish it on the route.",
        runId: "run-1", // W-778: the web dialog links to the route
      });
      expect(calls).toEqual([]);
    },
  );

  it("R8g (SA-913) an office-SKIPPED stop is not started: the confirm is asked (COUNTER_COMPLETE_ON_RUN), nothing written", async () => {
    order = orderRow("CONFIRMED", onRun("IN_PROGRESS", "SKIPPED"));
    const e = await errorOf(run());
    expect(e.getResponse()).toMatchObject({ code: "COUNTER_COMPLETE_ON_RUN", driverName: "Sam" });
    expect(calls).toEqual([]);
  });

  it("R8 a bare run link with no stop (a driver-created order) on an active run: COUNTER_COMPLETE_STOP_STARTED even WITH the confirm", async () => {
    order = orderRow("CONFIRMED", {
      ...onRun("IN_PROGRESS", "PENDING"),
      routeRunStopId: null,
      routeRunStop: null,
    });
    const e = await errorOf(run({ ...(cash as object), takeOffRun: true }));
    expect(e.getResponse()).toMatchObject({ code: "COUNTER_COMPLETE_STOP_STARTED" });
    expect(calls).toEqual([]);
  });

  it("SA-913 an OUT_FOR_DELIVERY route order on no run: the switch with the ONE pinned option, then DELIVERED (no CONFIRMED)", async () => {
    order = orderRow("OUT_FOR_DELIVERY", { fulfillPath: "ROUTE" });
    await run();
    expect(orders.updateFulfillPath).toHaveBeenCalledWith(
      order.id,
      { fulfillPath: "PICKUP" },
      staff,
      { fromOutForDelivery: true },
    );
    expect(calls.slice(0, 2)).toEqual([
      "updateFulfillPath:PICKUP",
      "changeStatus:DELIVERED:silent",
    ]);
  });

  it("R12 a finished run (COMPLETED) is not active: no confirm needed", async () => {
    order = orderRow("CONFIRMED", { ...onRun("COMPLETED", "COMPLETED"), routeRunId: "run-done" });
    await run();
    expect(calls[0]).toBe("updateFulfillPath:PICKUP");
  });

  // W-1286 PR-0 (SA-1202 C28): the result says why no invoice email went. `emailOutcome` is absent when none was due.
  describe("emailOutcome (W-1286, C28)", () => {
    const noEmail = (message: string) =>
      new BadRequestException({ code: API_ERROR_CODES.INVOICE_RECIPIENT_MISSING, message });

    it("T26 a customer with no email on file: NO_EMAIL_ON_FILE, and not emailed", async () => {
      inv.sendCompletionEmail.mockRejectedValue(noEmail("No email address on file."));
      const res: any = await run();
      expect(res.emailOutcome).toBe("NO_EMAIL_ON_FILE");
      expect(res.emailed).toBeUndefined();
    });

    it("T27 a send that is not delivered, or throws without the code: NOT_SENT", async () => {
      inv.sendCompletionEmail.mockResolvedValue({ delivered: false });
      expect(((await run()) as any).emailOutcome).toBe("NOT_SENT");
      claims.length = 0;
      order = orderRow("OUT_FOR_DELIVERY");
      invoices[0].payments = [];
      inv.sendCompletionEmail.mockRejectedValue(new Error("SMTP down"));
      expect(((await run(cash, "key-2")) as any).emailOutcome).toBe("NOT_SENT");
    });

    it("T27b a delivered send: EMAILED, with emailed still true", async () => {
      const res: any = await run();
      expect(res.emailOutcome).toBe("EMAILED");
      expect(res.emailed).toBe(true);
    });

    it("T28 a walk-in, and a replay after the email went: no emailOutcome at all", async () => {
      order = orderRow("OUT_FOR_DELIVERY", { customer: { isWalkIn: true } });
      const walkIn: any = await run();
      expect("emailOutcome" in walkIn).toBe(false);
      order = orderRow("OUT_FOR_DELIVERY");
      claims.length = 0;
      await run(cash, "key-2");
      const again: any = await run(cash, "key-2");
      expect("emailOutcome" in again).toBe(false);
    });

    it("T29 the reason is the typed code, never the message text: reworded still NO_EMAIL_ON_FILE, text alone is NOT_SENT", async () => {
      inv.sendCompletionEmail.mockRejectedValue(noEmail("Totally different wording."));
      expect(((await run()) as any).emailOutcome).toBe("NO_EMAIL_ON_FILE");
      claims.length = 0;
      order = orderRow("OUT_FOR_DELIVERY");
      invoices[0].payments = [];
      inv.sendCompletionEmail.mockRejectedValue(
        new BadRequestException("No email address on file for this customer."),
      );
      expect(((await run(cash, "key-2")) as any).emailOutcome).toBe("NOT_SENT");
    });
  });

  // W-3600: the invoice is emailed only when asked for; an older page leaves the field out and keeps its email.
  describe("emailInvoice (W-3600)", () => {
    const asked = (emailInvoice?: boolean) =>
      run({ payment: { method: "CASH", amount: 50 }, emailInvoice });
    const emails = () => calls.filter((c) => c === "completionEmail").length;

    it.each(["PICKUP", "ROUTE", "SHIP"])(
      "B1 a %s order, false: handed over, paid, issued, 0 emails and no emailOutcome",
      async (fulfillPath) => {
        order = orderRow("CONFIRMED", { fulfillPath });
        const res: any = await asked(false);
        expect(order.status).toBe("DELIVERED");
        expect(invoices[0].status).toBe("SENT");
        expect(res).toMatchObject({ paymentRecorded: true, paid: 50, balanceDue: 0 });
        expect(emails()).toBe(0);
        expect("emailOutcome" in res).toBe(false);
      },
    );

    it.each([true, undefined])("B2 %s: 1 email, as before", async (emailInvoice) => {
      const res: any = await asked(emailInvoice);
      expect(emails()).toBe(1);
      expect(res.emailOutcome).toBe("EMAILED");
    });

    it("B3 the same key again: false 0, then true 1, then true still 1, then false still 1; one payment", async () => {
      const counts: number[] = [];
      for (const answer of [false, true, true, false]) {
        await asked(answer);
        counts.push(emails());
      }
      expect(counts).toEqual([0, 1, 1, 1]);
      expect(inv.recordPayment).toHaveBeenCalledTimes(1);
    });

    it("B8 payment not recorded, then Retry with the same false: the payment, still 0 emails", async () => {
      mockLock.tenderNotAcquired = true;
      expect(((await asked(false)) as any).paymentRecorded).toBe(false);
      mockLock.tenderNotAcquired = false;
      expect(((await asked(false)) as any).paymentRecorded).toBe(true);
      expect(emails()).toBe(0);
    });
  });

  // W-2060: by the email step the goods are out and the money is stored, so nothing in that step may fail the answer.
  describe("a database error in the email step (W-2060)", () => {
    const { pickupClaimMock } = require("../../testing/pickup-claim-mock");
    const dbDown = () => new Error("connection lost");
    const readsClaimThen = (fail: () => never) =>
      prisma.auditLog.findFirst.mockImplementation(async () =>
        calls.includes("recordPayment") ? fail() : (claims[0] ?? null),
      );

    it.each([
      [
        "reading the claim",
        () =>
          readsClaimThen(() => {
            throw dbDown();
          }),
      ],
      [
        "reading the send record",
        () =>
          jest.spyOn(pickupClaimMock, "completionAlreadyRecorded").mockRejectedValueOnce(dbDown()),
      ],
      [
        "reserving the send",
        () => jest.spyOn(pickupClaimMock, "reserveCompletionEmail").mockRejectedValueOnce(dbDown()),
      ],
    ])(
      "T30 %s fails: the hand-over answers with the payment and NOT_SENT; a retry sends the one email and takes no money",
      async (_step, breakIt) => {
        breakIt();
        const res: any = await run();
        expect(order.status).toBe("DELIVERED");
        expect(res.paymentRecorded).toBe(true);
        expect(res.emailOutcome).toBe("NOT_SENT");
        expect(res.emailed).toBeUndefined();
        expect(calls).not.toContain("completionEmail");

        prisma.auditLog.findFirst.mockImplementation(async () => claims[0] ?? null);
        const again: any = await run();
        expect(again.emailOutcome).toBe("EMAILED");
        expect(calls.filter((c) => c === "completionEmail")).toHaveLength(1);
        expect(calls.filter((c) => c === "recordPayment")).toHaveLength(1);
      },
    );

    it("T31 the email went and only saving the flag failed: EMAILED, never NOT_SENT", async () => {
      jest.spyOn(pickupClaimMock, "finishCompletionEmail").mockRejectedValueOnce(dbDown());
      const res: any = await run();
      expect(res.emailOutcome).toBe("EMAILED");
      expect(res.emailed).toBe(true);
      expect(res.paymentRecorded).toBe(true);
      expect(calls.filter((c) => c === "completionEmail")).toHaveLength(1);
    });

    it("T32 the email went on an earlier call and saving the flag fails again: success, nothing sent, no outcome", async () => {
      require("../../testing/pickup-claim-mock").mockClaimStore.recorded = true;
      jest.spyOn(pickupClaimMock, "finishCompletionEmail").mockRejectedValueOnce(dbDown());
      const res: any = await run();
      expect(res.paymentRecorded).toBe(true);
      expect("emailOutcome" in res).toBe(false);
      expect(calls).not.toContain("completionEmail");
    });
  });

  // SA-913 R8 WITH the confirm (the locked take-off, its CAS, the skipped stop, the resume): R8b-d in
  // pickup-complete.complete-at-counter.db.spec.ts, on real Postgres.
});
