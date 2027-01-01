// W-2474: a stand-in for the cross-replica advisory lock (try = refuse while held); records the family and key asked for.
let mockLockLost = false;
let mockLockFailure: Error | null = null;
const mockLockOpts: { family: string; key: string; mode: string }[] = [];
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (
    opts: { family: string; key: string; mode: string },
    fn: () => Promise<unknown>,
  ) => {
    mockLockOpts.push(opts);
    if (mockLockFailure) throw mockLockFailure;
    if (mockLockLost) return { acquired: false };
    return { acquired: true, value: await fn() };
  },
}));

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockUnavailableError } from "../common/db-locks";
import { strictFake, strictMisses } from "../testing/strict-fake";
import {
  ESTIMATE_TAX_PRICED_SINCE,
  buildEstimateEmail,
  sendEstimateEmail,
  type EstimateSendEmailDeps,
} from "./estimate-send-email";

/**
 * W-2474: "Send" on an estimate emails it as a PDF. The estimate is rendered once from its stored figures, emailed once
 * (one ESTIMATE_SENT delivery row), and moves to SENT only after a DELIVERED email (`EmailService.send` never throws, it
 * returns `delivered:false`). Every refusal below happens before anything is rendered or sent.
 */
const PDF = Buffer.from("%PDF-1.4 acme");
const OPENED = "2026-12-01T10:00:00.000Z";

let misses: string[] = [];

type Over = {
  status?: string;
  customerEmail?: string | null;
  delivered?: boolean;
  updatedAt?: string;
  subtotal?: string;
  discount?: string;
  taxAmount?: string;
  total?: string;
  lineSubtotals?: string[];
  linesSavedAt?: string;
  expiresAt?: string | null;
  recent?: number;
  prior?: { toAddress: string; createdAt: Date } | null;
  claim?: { claimed: true } | { claimed: false; status: string | null };
  finance?: boolean;
  configured?: boolean;
  businessName?: string | null;
};

function setup(over: Over = {}) {
  const est: Record<string, any> = {
    id: "est-1",
    estimateNumber: "EST-2026-0001",
    status: over.status ?? "DRAFT",
    revision: 1,
    updatedAt: new Date(over.updatedAt ?? OPENED),
    createdAt: new Date("2026-11-30T09:00:00.000Z"),
    issueDate: null,
    expiresAt: over.expiresAt === undefined ? new Date("2027-01-31T00:00:00.000Z") : over.expiresAt,
    notes: null,
    terms: null,
    subtotal: over.subtotal ?? "100.00",
    discount: over.discount ?? "0.00",
    taxAmount: over.taxAmount ?? "8.00",
    total: over.total ?? "108.00",
    customer: {
      id: "c-1",
      businessName: "Acme Market",
      contactName: null,
      email: over.customerEmail === undefined ? "orders@acme.test" : over.customerEmail,
    },
    items: (over.lineSubtotals ?? ["100.00"]).map((subtotal, i) => ({
      id: `l-${i}`,
      description: "Cola 12oz",
      qty: "1",
      boxes: null,
      pieces: null,
      unitLabel: null,
      unitPrice: subtotal,
      subtotal,
      createdAt: new Date("2026-09-10T09:00:00.000Z"), // as old as its price, whenever it was saved
      updatedAt: new Date(over.linesSavedAt ?? "2026-11-30T09:00:00.000Z"),
    })),
  };
  const calls: string[] = [];
  const base = {
    prisma: {
      getTenantId: () => "tenant-acme",
      emailDelivery: {
        findFirst: jest.fn(async () => over.prior ?? null),
        count: jest.fn(async (_args: { where: Record<string, any> }) => over.recent ?? 0),
      },
    },
    estimates: {
      findOne: jest.fn(async () => {
        calls.push("read");
        return est;
      }),
      claimEmailSend: jest.fn(async () => {
        calls.push("claim");
        const r = over.claim ?? { claimed: true as const };
        if (r.claimed) {
          est.status = "SENT";
          est.updatedAt = new Date("2026-12-01T10:05:00.000Z");
        }
        return r;
      }),
    },
    emailService: {
      isEmailConfigured: jest.fn(async () => over.configured ?? true),
      send: jest.fn(async (_msg: Record<string, any>) => {
        calls.push("send");
        return over.delivered === false
          ? { delivered: false, transport: "smtp", error: "550 mailbox full" }
          : { delivered: true, transport: "smtp" };
      }),
    },
    pdf: {
      loadTenant: jest.fn(async () => ({
        businessName: over.businessName === undefined ? "Acme Supply" : over.businessName,
      })),
      render: jest.fn(async () => {
        calls.push("render");
        return PDF;
      }),
    },
    canTypeRecipient: jest.fn(async () => over.finance ?? false),
  };
  const deps = strictFake(base, "deps", misses) as unknown as EstimateSendEmailDeps;
  return { deps, base, calls, est };
}

const refusal = async (p: Promise<unknown>): Promise<any> =>
  p.then(
    () => null,
    (e) => e,
  );
const body = (e: any) => e.getResponse() as Record<string, any>;
const NOW = new Date("2026-12-01T10:02:00.000Z");
const call = (
  deps: EstimateSendEmailDeps,
  input: { to?: string; expectedUpdatedAt?: string } = {},
) =>
  sendEstimateEmail({ ...deps, now: NOW }, "est-1", {
    expectedUpdatedAt: OPENED,
    ...input,
  });

describe("sendEstimateEmail (W-2474)", () => {
  misses = strictMisses();

  it("emails a draft once with the PDF attached and marks it sent only after delivery", async () => {
    const { deps, base, calls } = setup();
    const res = await call(deps);
    expect(calls).toEqual(["read", "render", "send", "claim", "read"]);
    expect(base.emailService.send).toHaveBeenCalledTimes(1);
    expect(base.emailService.send.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        tenantId: "tenant-acme",
        to: "orders@acme.test",
        subject: "Estimate EST-2026-0001 from Acme Supply",
        attachments: [
          { filename: "Estimate-EST-2026-0001.pdf", content: PDF, contentType: "application/pdf" },
        ],
        delivery: {
          tenantId: "tenant-acme",
          kind: "ESTIMATE_SENT",
          entityType: "Estimate",
          entityId: "est-1",
        },
      }),
    );
    expect(base.estimates.claimEmailSend).toHaveBeenCalledWith("est-1", OPENED);
    expect(res).toEqual(expect.objectContaining({ status: "SENT", sentTo: "orders@acme.test" }));
  });

  it("a send that loses the per-estimate lock is a coded 409 and sends nothing", async () => {
    const { deps, base, calls } = setup();
    mockLockLost = true;
    mockLockOpts.length = 0;
    try {
      const e = await refusal(call(deps));
      expect(e).toBeInstanceOf(ConflictException);
      expect(body(e)).toEqual({
        code: API_ERROR_CODES.ESTIMATE_SEND_IN_PROGRESS,
        message: "This estimate is already being sent. Wait a moment, then check its status.",
      });
      expect(calls).toEqual([]);
      expect(base.emailService.send).not.toHaveBeenCalled();
      expect(mockLockOpts).toEqual([
        { family: "estimate-send", key: "tenant-acme:est-1", mode: "try", waitMs: 20_000 },
      ]);
    } finally {
      mockLockLost = false;
    }
  });

  it("a lost lock connection is the coded 503, with nothing sent", async () => {
    const { deps, base } = setup();
    mockLockFailure = new LockUnavailableError("pool full");
    try {
      const e = await refusal(call(deps));
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect(base.emailService.send).not.toHaveBeenCalled();
    } finally {
      mockLockFailure = null;
    }
  });

  it("an undelivered email leaves the estimate a draft", async () => {
    const { deps, base } = setup({ delivered: false });
    const e = await refusal(call(deps));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(body(e).code).toBe("EMAIL_SEND_FAILED");
    expect(body(e).message).toMatch(/550 mailbox full/);
    expect(base.estimates.claimEmailSend).not.toHaveBeenCalled();
  });

  it("email not set up refuses before any render", async () => {
    const { deps, base } = setup({ configured: false });
    const e = await refusal(call(deps));
    expect(body(e).code).toBe("EMAIL_NOT_CONFIGURED");
    expect(base.pdf.render).not.toHaveBeenCalled();
    expect(base.emailService.send).not.toHaveBeenCalled();
  });

  it.each([null, "", "no-email+abc@placeholder.local"])(
    "a sentinel address on file (%p) and no To refuses before any render",
    async (customerEmail) => {
      const { deps, base } = setup({ customerEmail });
      const e = await refusal(call(deps));
      expect(body(e).code).toBe("INVOICE_RECIPIENT_MISSING");
      expect(base.pdf.render).not.toHaveBeenCalled();
      expect(base.emailService.send).not.toHaveBeenCalled();
    },
  );

  it("refuses to email an ACCEPTED estimate and writes nothing", async () => {
    const { deps, base } = setup({ status: "ACCEPTED" });
    const e = await refusal(call(deps));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toMatch(/Accepted/);
    expect(base.emailService.send).not.toHaveBeenCalled();
    expect(base.estimates.claimEmailSend).not.toHaveBeenCalled();
  });

  it.each(["CONVERTED", "DECLINED", "VOID"])(
    "a %s estimate is refused with no render and no send",
    async (status) => {
      const { deps, base } = setup({ status });
      const e = await refusal(call(deps));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toContain(status.charAt(0) + status.slice(1).toLowerCase());
      expect(base.pdf.render).not.toHaveBeenCalled();
      expect(base.emailService.send).not.toHaveBeenCalled();
    },
  );

  it("a second call with the draft-era updatedAt answers already sent and emails nothing", async () => {
    const { deps, base } = setup({
      prior: { toAddress: "orders@acme.test", createdAt: new Date("2026-12-01T10:05:00.000Z") },
    });
    await call(deps);
    const e = await refusal(call(deps));
    expect(e).toBeInstanceOf(ConflictException);
    expect(body(e)).toEqual(
      expect.objectContaining({
        code: "ESTIMATE_ALREADY_SENT",
        sentTo: "orders@acme.test",
        sentAt: "2026-12-01T10:05:00.000Z",
      }),
    );
    expect(base.emailService.send).toHaveBeenCalledTimes(1);
  });

  it("already sent with no delivered email on record carries no address", async () => {
    const { deps, base } = setup({ status: "SENT", updatedAt: "2026-12-01T10:05:00.000Z" });
    const e = await refusal(call(deps));
    expect(body(e).code).toBe("ESTIMATE_ALREADY_SENT");
    expect(body(e).sentTo).toBeUndefined();
    expect(base.emailService.send).not.toHaveBeenCalled();
  });

  it("a stale updatedAt on a draft refuses with nothing emailed", async () => {
    const { deps, base } = setup({ updatedAt: "2026-12-01T10:01:00.000Z" });
    const e = await refusal(call(deps));
    expect(e).toBeInstanceOf(ConflictException);
    expect(body(e).code).toBe("ESTIMATE_CHANGED");
    expect(base.pdf.render).not.toHaveBeenCalled();
    expect(base.emailService.send).not.toHaveBeenCalled();
  });

  it("an updatedAt that cannot be read as a date counts as changed", async () => {
    const { deps, base } = setup();
    const e = await refusal(call(deps, { expectedUpdatedAt: "not-a-date" }));
    expect(body(e).code).toBe("ESTIMATE_CHANGED");
    expect(base.emailService.send).not.toHaveBeenCalled();
  });

  it("stored totals that break the invariants refuse", async () => {
    const { deps, base } = setup({
      lineSubtotals: ["20.00"],
      subtotal: "20.00",
      taxAmount: "-100.00",
      total: "-80.00",
    });
    const e = await refusal(call(deps));
    expect(body(e).code).toBe("MONEY_INVARIANT");
    expect(base.pdf.render).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the lines do not sum to the subtotal",
      { lineSubtotals: ["100.00"], subtotal: "120.00", taxAmount: "0.00", total: "120.00" },
    ],
    [
      "subtotal and tax do not give the total",
      { lineSubtotals: ["100.00"], subtotal: "100.00", taxAmount: "8.00", total: "10019.00" },
    ],
  ])("stored totals that do not reconcile refuse (%s)", async (_name, over) => {
    const { deps, base } = setup(over);
    const e = await refusal(call(deps));
    expect(body(e).code).toBe("MONEY_INVARIANT");
    expect(base.pdf.render).not.toHaveBeenCalled();
    expect(base.emailService.send).not.toHaveBeenCalled();
  });

  it("a stored line subtotal of NaN is a MONEY_INVARIANT 400, not a 500, and renders nothing", async () => {
    const { deps, base } = setup({ lineSubtotals: ["NaN"] });
    const e = await refusal(call(deps));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(body(e).code).toBe("MONEY_INVARIANT");
    expect(base.pdf.render).not.toHaveBeenCalled();
  });

  it.each([
    ["a tax that adds up", { taxAmount: "9999.00", total: "10099.00" }],
    ["no tax", { taxAmount: "0.00", total: "100.00" }],
  ])("an estimate priced before quotes carried tax is refused (%s)", async (_name, money) => {
    const { deps, base } = setup({ ...money, linesSavedAt: "2026-09-10T09:00:00.000Z" });
    const e = await refusal(call(deps));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(body(e).code).toBe("ESTIMATE_NEEDS_REPRICE");
    expect(base.pdf.render).not.toHaveBeenCalled();
    expect(base.emailService.send).not.toHaveBeenCalled();
  });

  it.each([
    [
      "DRAFT",
      "This estimate was priced before estimates carried tax. Open Edit and save it to re-price.",
    ],
    [
      "SENT",
      "This estimate was priced before estimates carried tax. Turn it back to a draft, then save it. This makes a new revision at today's prices.",
    ],
  ])("the re-price refusal names the real next step for a %s estimate", async (status, message) => {
    const { deps } = setup({ status, linesSavedAt: "2026-09-10T09:00:00.000Z" });
    const e = await refusal(call(deps));
    expect(body(e).code).toBe("ESTIMATE_NEEDS_REPRICE");
    expect(body(e).message).toBe(message);
  });

  it("an estimate with no lines is judged on its own createdAt", async () => {
    const { deps, est } = setup({
      lineSubtotals: [],
      subtotal: "0.00",
      taxAmount: "0.00",
      total: "0.00",
    });
    est.createdAt = new Date("2026-09-10T09:00:00.000Z");
    const e = await refusal(call(deps));
    expect(body(e).code).toBe("ESTIMATE_NEEDS_REPRICE");
  });

  it("an estimate whose lines were priced on the cutoff sends", async () => {
    const { deps, base } = setup({ linesSavedAt: ESTIMATE_TAX_PRICED_SINCE.toISOString() });
    await call(deps);
    expect(base.emailService.send).toHaveBeenCalledTimes(1);
  });

  it("the sixth email of one estimate inside 15 minutes is refused", async () => {
    const { deps, base } = setup({ recent: 5 });
    const e = await refusal(call(deps));
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(429);
    expect(body(e).code).toBe("EMAIL_SEND_THROTTLED");
    expect(body(e).message).toMatch(/estimate/i);
    expect(base.pdf.render).not.toHaveBeenCalled();
    const where = base.prisma.emailDelivery.count.mock.calls[0][0].where;
    expect(where).toEqual(
      expect.objectContaining({
        tenantId: "tenant-acme",
        kind: "ESTIMATE_SENT",
        entityType: "Estimate",
        entityId: "est-1",
      }),
    );
    expect(where.createdAt.gte).toEqual(new Date(NOW.getTime() - 15 * 60_000));
  });

  it("the fifth email inside the window still sends", async () => {
    const { deps, base } = setup({ recent: 4 });
    await call(deps);
    expect(base.emailService.send).toHaveBeenCalledTimes(1);
  });

  describe("a typed address that differs from the one on file needs FINANCE", () => {
    it("refuses for a viewer without FINANCE and sends nothing", async () => {
      const { deps, base } = setup({ finance: false });
      const e = await refusal(call(deps, { to: "someone@acme.test" }));
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(body(e)).toEqual(
        expect.objectContaining({ code: "PERMISSION_DENIED", groups: ["FINANCE"] }),
      );
      expect(base.emailService.send).not.toHaveBeenCalled();
      expect(base.pdf.render).not.toHaveBeenCalled();
    });

    it("sends to the address on file when there is no To", async () => {
      const { deps, base } = setup({ finance: false });
      await call(deps);
      expect(base.emailService.send.mock.calls[0][0].to).toBe("orders@acme.test");
    });

    it("sends to the address on file when the typed one is the same in other case", async () => {
      const { deps, base } = setup({ finance: false });
      await call(deps, { to: " ORDERS@Acme.test " });
      expect(base.emailService.send.mock.calls[0][0].to).toBe("orders@acme.test");
      expect(base.canTypeRecipient).not.toHaveBeenCalled();
    });

    it("uses a FINANCE viewer's typed address", async () => {
      const { deps, base } = setup({ finance: true });
      const res = await call(deps, { to: "other@acme.test" });
      expect(base.emailService.send.mock.calls[0][0].to).toBe("other@acme.test");
      expect(res.sentTo).toBe("other@acme.test");
    });

    it("a customer with no address on file needs FINANCE to type one", async () => {
      const { deps, base } = setup({ finance: false, customerEmail: null });
      const e = await refusal(call(deps, { to: "new@acme.test" }));
      expect(body(e).code).toBe("PERMISSION_DENIED");
      expect(base.emailService.send).not.toHaveBeenCalled();
    });
  });

  describe("a claim miss names what happened", () => {
    it("SENT is a success", async () => {
      const { deps } = setup({ claim: { claimed: false, status: "SENT" } });
      const res = await call(deps);
      expect(res.sentTo).toBe("orders@acme.test");
    });

    it("DRAFT is a 409 that says to email it again", async () => {
      const { deps } = setup({ claim: { claimed: false, status: "DRAFT" } });
      const e = await refusal(call(deps));
      expect(e).toBeInstanceOf(ConflictException);
      expect(body(e).code).toBe("ESTIMATE_CHANGED_WHILE_EMAILING");
      expect(body(e).message).toMatch(/email it again/i);
    });

    it.each(["ACCEPTED", "DECLINED", "CONVERTED", "VOID"])(
      "%s is a 409 that names the status and never says again",
      async (status) => {
        const { deps } = setup({ claim: { claimed: false, status } });
        const e = await refusal(call(deps));
        expect(e).toBeInstanceOf(ConflictException);
        expect(body(e).code).toBe("ESTIMATE_CLOSED_WHILE_EMAILING");
        expect(body(e).message).toContain(status.charAt(0) + status.slice(1).toLowerCase());
        expect(body(e).message).not.toMatch(/again/i);
      },
    );

    it("no row is a 404", async () => {
      const { deps } = setup({ claim: { claimed: false, status: null } });
      expect(await refusal(call(deps))).toBeInstanceOf(NotFoundException);
    });
  });
});

describe("buildEstimateEmail (W-2474)", () => {
  const est = {
    estimateNumber: "EST-2026-0001",
    expiresAt: new Date("2027-01-31T00:00:00.000Z") as Date | null,
    customer: { businessName: "Acme Market" },
  };

  it("is the approved wording", () => {
    const m = buildEstimateEmail(est, "Acme Supply");
    expect(m.subject).toBe("Estimate EST-2026-0001 from Acme Supply");
    expect(m.text).toBe(
      "Your estimate EST-2026-0001 from Acme Supply is attached. It is valid until 31 Jan 2027. Reply to this email with any questions.",
    );
    expect(m.pdfFilename).toBe("Estimate-EST-2026-0001.pdf");
  });

  it("escapes the business name, the number and the customer name", () => {
    const m = buildEstimateEmail(
      { ...est, estimateNumber: "EST-<b>1</b>", customer: { businessName: "<i>Acme</i>" } },
      "Acme <script>x</script> & Sons",
    );
    expect(m.html).toContain("Acme &lt;script&gt;x&lt;/script&gt; &amp; Sons");
    expect(m.html).toContain("EST-&lt;b&gt;1&lt;/b&gt;");
    expect(m.html).not.toContain("<script>");
    expect(m.html).not.toContain("<b>1</b>");
    expect(m.html).not.toContain("<i>Acme</i>");
    expect(m.pdfFilename).toBe("Estimate-EST-_b_1__b.pdf");
  });

  it("has no valid-until sentence when expiresAt is null", () => {
    const m = buildEstimateEmail({ ...est, expiresAt: null }, "Acme Supply");
    expect(m.text).not.toMatch(/valid until/i);
    expect(m.text).toBe(
      "Your estimate EST-2026-0001 from Acme Supply is attached. Reply to this email with any questions.",
    );
  });

  it("the subject has no 'from' when the business name is missing", () => {
    for (const name of [null, undefined, "  "]) {
      const m = buildEstimateEmail(est, name);
      expect(m.subject).toBe("Estimate EST-2026-0001");
      expect(m.subject).not.toMatch(/from/);
      expect(m.text).not.toMatch(/ from /);
    }
  });
});
