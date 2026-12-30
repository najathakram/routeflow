import { InvoicesController } from "./invoices.controller";
import type { JwtPayload } from "../auth/jwt-payload.interface";

/**
 * H3b — the acting user rides POST /invoices and PATCH /invoices/:id into the service, where a typed price
 * is judged against the customer's tier price and a real override is stamped `overriddenBy`. Without it
 * (an internal caller) the service judges nothing, so the controller must always pass `user.sub`.
 */
describe("InvoicesController — the acting user reaches create/update (H3b)", () => {
  const service = {
    create: jest.fn(),
    update: jest.fn(),
    voidInvoice: jest.fn(),
    unvoidInvoice: jest.fn(),
    revertInvoiceToDraft: jest.fn(),
    reopenInvoice: jest.fn(),
    deleteInvoice: jest.fn(),
  };
  const controller = new InvoicesController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never, // PrismaService (W-2587)
  );
  const user = { sub: "user-1" } as JwtPayload;

  beforeEach(() => jest.clearAllMocks());

  it("create passes the body and the whole actor (row 510 override needs the role)", async () => {
    const dto = { customerId: "c1", items: [] } as never;
    await controller.create(dto, user);
    // SA-982 PR-2: POST /invoices alone names the invoices.manual census site (a recurring run passes none)
    expect(service.create).toHaveBeenCalledWith(dto, user, {
      source: "request",
      warnSite: "invoices.manual",
    });
  });

  it("void passes the id, the acting user and the reason body (W-870: VOID_SALE needs the principal; W-1504 PR-2: the reason reaches the audit row)", async () => {
    const dto = { reason: "Duplicate" };
    await controller.void("inv-1", dto, user);
    expect(service.voidInvoice).toHaveBeenCalledWith("inv-1", user, dto);
  });

  it("W-1504 PR-2: revert-to-draft, reopen and delete pass the acting user (their audit rows name who did it)", async () => {
    await controller.revertToDraft("inv-1", user);
    await controller.reopenInvoice("inv-1", user);
    await controller.deleteInvoice("inv-1", user);
    expect(service.revertInvoiceToDraft).toHaveBeenCalledWith("inv-1", user);
    expect(service.reopenInvoice).toHaveBeenCalledWith("inv-1", user);
    expect(service.deleteInvoice).toHaveBeenCalledWith("inv-1", user);
  });

  it("unvoid passes the id, the actor AND the ack body (row 460: without them the unvoid is judged for nobody and a warned one can never be acknowledged)", async () => {
    const dto = {
      warningHash: "rw1:abc",
      restrictionOverrides: [],
      reason: "typed by staff",
    } as never;
    await controller.unvoid("inv-1", dto, user);
    expect(service.unvoidInvoice).toHaveBeenCalledWith("inv-1", user, dto);
  });

  it("update passes the id, the body and the whole actor (row 510 override needs the role)", async () => {
    const dto = { items: [] } as never;
    await controller.update("inv-1", dto, user);
    expect(service.update).toHaveBeenCalledWith("inv-1", dto, user, {
      userAgent: undefined,
      appVersion: undefined,
      xClient: undefined,
    });
  });
});

/** W-1443 (R-239 M1): the private copy goes to the person who pressed Send, never in a support session. */
describe("InvoicesController.sendEmail - copyActorId (W-1443)", () => {
  const service = { sendEmail: jest.fn() };
  const controller = new InvoicesController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never, // PrismaService (W-2587)
  );
  beforeEach(() => jest.clearAllMocks());

  it("names the sender as copyActorId", async () => {
    const user = { sub: "u-ops" } as JwtPayload;
    await controller.sendEmail("inv-1", {}, user);
    expect(service.sendEmail).toHaveBeenCalledWith("inv-1", undefined, undefined, "u-ops", {
      copyActorId: "u-ops",
      principal: user, // C-2: the credit gate's denial shows staff the figures
      staffCc: { remove: undefined }, // IF-8b: a staff send carries the dialog's CC choices
    });
  });

  it("W-3455: passes the version the sender was shown on to the service", async () => {
    const user = { sub: "u-ops" } as JwtPayload;
    await controller.sendEmail("inv-1", { expectedUpdatedAt: "2026-12-01T10:00:00.000Z" }, user);
    expect(service.sendEmail.mock.calls[0][4]).toMatchObject({
      expectedUpdatedAt: "2026-12-01T10:00:00.000Z",
    });
  });

  it.each([null, "2026-12-01T09:00:00.000Z"])(
    "W-3664: passes the last email the page showed on to the service (%s)",
    async (shownLastSentAt) => {
      await controller.sendEmail("inv-1", { shownLastSentAt }, { sub: "u-ops" } as JwtPayload);
      expect(service.sendEmail.mock.calls[0][4]).toMatchObject({ shownLastSentAt });
    },
  );

  it("a sender with a ready-made access gets no copy (W-3531)", async () => {
    const user = { sub: "u-ops", access: "INVOICES_AND_PAYMENTS" } as JwtPayload;
    await controller.sendEmail("inv-1", {}, user);
    expect(service.sendEmail.mock.calls[0][4]).toMatchObject({ copyActorId: null });
  });

  it("a support session (impersonatedBy set) gets no copy, even though sub is a real admin", async () => {
    const user = { sub: "u-admin", impersonatedBy: "sa-1" } as JwtPayload;
    await controller.sendEmail("inv-1", {}, user);
    expect(service.sendEmail).toHaveBeenCalledWith("inv-1", undefined, undefined, "u-admin", {
      copyActorId: null,
      principal: user,
      staffCc: { remove: undefined },
    });
  });
});

/** W-1503 A3: the staff record route, and only it, asks for the hand-split check, naming the person. */
describe("InvoicesController.recordStandalonePayment - handSplit (W-1503 A3)", () => {
  const service = { recordStandalonePayment: jest.fn() };
  const controller = new InvoicesController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never, // PrismaService (W-2587)
  );

  it("passes the acting user as the hand-split principal, with SEEN_MATCHES", async () => {
    const user = { sub: "op-1", role: "OPERATOR", tenantId: "t-1" } as JwtPayload;
    const dto = { customerId: "c1", totalAmount: 10, method: "CASH", allocations: [] } as never;
    await controller.recordStandalonePayment(dto, user);
    expect(service.recordStandalonePayment).toHaveBeenCalledWith(
      dto,
      expect.objectContaining({ allocationCheck: "SEEN_MATCHES", handSplit: { principal: user } }),
    );
  });
});
