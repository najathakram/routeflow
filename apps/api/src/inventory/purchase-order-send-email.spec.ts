// B1549: an in-process stand-in for the cross-replica advisory lock (try = refuse while held), so two sends can race here.
const mockHeld = new Set<string>();
let mockLockFailure: Error | null = null;
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (opts: { family: string; key: string }, fn: () => Promise<unknown>) => {
    if (mockLockFailure) throw mockLockFailure;
    const k = `${opts.family}:${opts.key}`;
    if (mockHeld.has(k)) return { acquired: false };
    mockHeld.add(k);
    try {
      return { acquired: true, value: await fn() };
    } finally {
      mockHeld.delete(k);
    }
  },
}));

import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockUnavailableError } from "../common/db-locks";
import {
  buildPurchaseOrderEmail,
  sendPurchaseOrderEmail,
  type PoSendEmailDeps,
} from "./purchase-order-send-email";

/**
 * W-1477 S3a (row 11, send to supplier). On master "Send" only flips DRAFT to SENT and nothing reaches the supplier.
 * With `email: true` the PO is rendered once, emailed to the supplier with the PDF attached and recorded as one
 * PURCHASE_ORDER_SENT delivery, and only a DELIVERED email moves it to SENT (FIX 7209030264: `send` never throws, it
 * returns `delivered:false`, so a failed email must leave the PO a draft).
 */
const PDF = Buffer.from("%PDF-1.4 acme");

function setup(
  over: {
    status?: string;
    supplierEmail?: string | null;
    delivered?: boolean;
    /** R-610: the address of an earlier delivered PURCHASE_ORDER_SENT email for this PO, if any. */
    priorSentTo?: string;
  } = {},
) {
  const po = {
    id: "po-1",
    poNumber: "PO-2026-0007",
    status: over.status ?? "DRAFT",
    createdAt: new Date("2026-11-30T15:00:00.000Z"),
    expectedDate: null,
    notes: null,
    totalAmount: "65.00",
    supplier: {
      name: "Acme Supply Co",
      contactName: null,
      email: over.supplierEmail === undefined ? "orders@acme.test" : over.supplierEmail,
      phone: null,
      addressLine1: null,
      addressLine2: null,
      city: null,
      state: null,
      zip: null,
    },
    items: [],
  };
  const calls: string[] = [];
  const deps = {
    prisma: {
      getTenantId: () => "tenant-acme",
      emailDelivery: {
        findFirst: jest.fn(async () => {
          calls.push("prior");
          return over.priorSentTo ? { toAddress: over.priorSentTo } : null;
        }),
      },
    },
    inventory: {
      getPurchaseOrder: jest.fn(async () => {
        calls.push("read");
        return po;
      }),
      sendPurchaseOrder: jest.fn(async () => {
        calls.push("flip");
        return { ...po, status: "SENT" };
      }),
    },
    emailService: {
      isEmailConfigured: jest.fn(async () => true),
      send: jest.fn(async () => {
        calls.push("send");
        return over.delivered === false
          ? { delivered: false, transport: "smtp", error: "550 mailbox full" }
          : { delivered: true, transport: "smtp" };
      }),
    },
    pdf: {
      loadTenant: jest.fn(async () => ({ businessName: "Acme Foods" })),
      render: jest.fn(async () => {
        calls.push("render");
        return PDF;
      }),
    },
  } as unknown as PoSendEmailDeps & {
    prisma: { emailDelivery: { findFirst: jest.Mock } };
    inventory: { getPurchaseOrder: jest.Mock; sendPurchaseOrder: jest.Mock };
    emailService: { isEmailConfigured: jest.Mock; send: jest.Mock };
    pdf: { loadTenant: jest.Mock; render: jest.Mock };
  };
  return { deps, calls, po };
}

const refusal = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e) => e,
  );

describe("sendPurchaseOrderEmail (W-1477 S3a)", () => {
  it("emails the supplier once with the PDF attached and one delivery row, then flips to SENT", async () => {
    const { deps, calls } = setup();
    const res = await sendPurchaseOrderEmail(deps, "po-1");
    expect(calls).toEqual(["read", "prior", "render", "send", "flip"]);
    const sent = deps.emailService.send.mock.calls[0][0];
    expect(sent).toEqual(
      expect.objectContaining({
        tenantId: "tenant-acme",
        to: "orders@acme.test",
        subject: "Purchase order PO-2026-0007 from Acme Foods",
        attachments: [
          { filename: "PO-2026-0007.pdf", content: PDF, contentType: "application/pdf" },
        ],
        delivery: {
          tenantId: "tenant-acme",
          kind: "PURCHASE_ORDER_SENT",
          entityType: "PurchaseOrder",
          entityId: "po-1",
        },
      }),
    );
    expect(res).toEqual(expect.objectContaining({ status: "SENT", sentTo: "orders@acme.test" }));
  });

  it("an entered address wins over the supplier's", async () => {
    const { deps } = setup();
    const res = await sendPurchaseOrderEmail(deps, "po-1", "buyer@acme.test");
    expect(deps.emailService.send.mock.calls[0][0].to).toBe("buyer@acme.test");
    expect(res.sentTo).toBe("buyer@acme.test");
  });

  it("a failed delivery is a 400 and the PO stays a draft", async () => {
    const { deps } = setup({ delivered: false });
    const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toEqual(expect.objectContaining({ code: "EMAIL_SEND_FAILED" }));
    expect(e.getResponse().message).toMatch(/550 mailbox full/);
    expect(deps.inventory.sendPurchaseOrder).not.toHaveBeenCalled();
  });

  it.each([null, "", "no-email+abc@placeholder.local"])(
    "no routable supplier address (%p) is a coded 400 before anything is rendered or sent",
    async (supplierEmail) => {
      const { deps } = setup({ supplierEmail });
      const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.getResponse()).toEqual(
        expect.objectContaining({
          code: "PO_SUPPLIER_EMAIL_MISSING",
          message:
            "Add an email address for this supplier, or enter one, to email the purchase order.",
        }),
      );
      expect(deps.pdf.render).not.toHaveBeenCalled();
      expect(deps.emailService.send).not.toHaveBeenCalled();
    },
  );

  it("email not set up is a coded 400 and nothing is rendered or sent", async () => {
    const { deps } = setup();
    deps.emailService.isEmailConfigured.mockResolvedValue(false);
    const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
    expect(e.getResponse()).toEqual(expect.objectContaining({ code: "EMAIL_NOT_CONFIGURED" }));
    expect(deps.pdf.render).not.toHaveBeenCalled();
    expect(deps.emailService.send).not.toHaveBeenCalled();
  });

  it.each(["SENT", "PARTIAL", "RECEIVED", "CLOSED"])(
    "a %s PO is refused before any email (send is DRAFT only)",
    async (status) => {
      const { deps } = setup({ status });
      const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toBe("Only DRAFT purchase orders can be sent");
      expect(deps.emailService.send).not.toHaveBeenCalled();
    },
  );

  it("an unknown PO is the read's 404", async () => {
    const { deps } = setup();
    deps.inventory.getPurchaseOrder.mockRejectedValue(
      new NotFoundException("Purchase order not found"),
    );
    const e = await refusal(sendPurchaseOrderEmail(deps, "po-x"));
    expect(e).toBeInstanceOf(NotFoundException);
    expect(deps.emailService.send).not.toHaveBeenCalled();
  });
});

describe("buildPurchaseOrderEmail (W-1477 S3a)", () => {
  it("names the PO, the business and the expected date when set", () => {
    const mail = buildPurchaseOrderEmail(
      { poNumber: "PO-2026-0007", expectedDate: "2026-12-04T00:00:00.000Z" },
      "Acme Foods",
    );
    expect(mail.subject).toBe("Purchase order PO-2026-0007 from Acme Foods");
    expect(mail.text).toBe(
      "Please find purchase order PO-2026-0007 attached. We expect delivery by Dec 4, 2026. Reply to this email with any questions.",
    );
    expect(mail.layout.heading).toBe("Purchase order");
    expect(mail.pdfFilename).toBe("PO-2026-0007.pdf");
  });

  it("without a business name or expected date it still reads whole", () => {
    const mail = buildPurchaseOrderEmail({ poNumber: "PO-2026-0007", expectedDate: null }, null);
    expect(mail.subject).toBe("Purchase order PO-2026-0007");
    expect(mail.text).toBe(
      "Please find purchase order PO-2026-0007 attached. Reply to this email with any questions.",
    );
  });
});

describe("sendPurchaseOrderEmail: a delivered email is never sent twice (W-1477 S3b, R-610)", () => {
  const lockExhausted = () =>
    new ServiceUnavailableException({
      code: API_ERROR_CODES.LOCK_UNAVAILABLE,
      message: "Another stock change was in progress. Nothing was saved; please retry.",
    });

  it("a delivered email whose flip runs out of lock retries says it was sent and the status did not move", async () => {
    const { deps } = setup();
    deps.inventory.sendPurchaseOrder.mockRejectedValue(lockExhausted());
    const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
    expect(deps.emailService.send).toHaveBeenCalledTimes(1);
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    const body = e.getResponse();
    expect(body.code).toBe(API_ERROR_CODES.PO_SENT_STATUS_PENDING);
    expect(body.message).toBe(
      "Sent PO-2026-0007 to orders@acme.test, but its status didn't update. Refresh to see it. Sending again won't email the supplier twice.",
    );
    expect(body.message).not.toMatch(/Nothing was saved/);
  });

  it("a retry after a delivered email only flips: no render, no second email, and it names the address it went to", async () => {
    const { deps, calls } = setup({ priorSentTo: "buyer@acme.test" });
    const res: any = await sendPurchaseOrderEmail(deps, "po-1", "someone-else@acme.test");
    expect(calls).toEqual(["read", "prior", "flip"]);
    expect(deps.emailService.send).not.toHaveBeenCalled();
    expect(deps.pdf.render).not.toHaveBeenCalled();
    expect(res.status).toBe("SENT");
    expect(res.sentTo).toBe("buyer@acme.test");
    expect(deps.prisma.emailDelivery.findFirst).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-acme",
        kind: "PURCHASE_ORDER_SENT",
        entityType: "PurchaseOrder",
        entityId: "po-1",
        status: "SENT",
      },
      orderBy: { createdAt: "desc" },
      select: { toAddress: true },
    });
  });

  it("any other flip error is passed on as it is", async () => {
    const { deps } = setup();
    deps.inventory.sendPurchaseOrder.mockRejectedValue(
      new BadRequestException("Only DRAFT purchase orders can be sent"),
    );
    const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toBe("Only DRAFT purchase orders can be sent");
  });
});

describe("sendPurchaseOrderEmail: the po-send lock (B1549)", () => {
  afterEach(() => {
    mockLockFailure = null;
    mockHeld.clear();
  });

  it("two parallel sends email once, and the second is a coded 409", async () => {
    const { deps } = setup();
    let release!: () => void;
    deps.emailService.send.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ delivered: true, transport: "smtp" });
        }),
    );
    const first = sendPurchaseOrderEmail(deps, "po-1");
    const second = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
    expect(second).toBeInstanceOf(ConflictException);
    expect(second.getResponse().code).toBe(API_ERROR_CODES.PO_SEND_IN_PROGRESS);
    // let the first send reach the email, then finish it
    await new Promise((r) => setImmediate(r));
    release();
    await first;
    expect(deps.emailService.send).toHaveBeenCalledTimes(1);
    expect(mockHeld.size).toBe(0);
  });

  it("a lost lock connection is a coded 503 and nothing is sent", async () => {
    const { deps } = setup();
    mockLockFailure = new LockUnavailableError(new Error("pool exhausted"));
    const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse().code).toBe(API_ERROR_CODES.LOCK_UNAVAILABLE);
    expect(deps.emailService.send).not.toHaveBeenCalled();
  });

  it("no tenant is refused before a lock key is built", async () => {
    const { deps } = setup();
    (deps.prisma as any).getTenantId = () => null;
    const e = await refusal(sendPurchaseOrderEmail(deps, "po-1"));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(deps.emailService.send).not.toHaveBeenCalled();
  });
});
