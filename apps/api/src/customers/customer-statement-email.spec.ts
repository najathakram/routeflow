import { BadRequestException, NotFoundException } from "@nestjs/common";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { CustomersController } from "./customers.controller";
import { EMAIL_KINDS, EMAIL_KIND_AUDIENCE } from "../email/email-kinds";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  buildStatementEmail,
  CustomerStatementEmailService,
  sendCustomerStatementEmail,
} from "./customer-statement-email";
import { SendStatementEmailDto } from "./dto/send-statement-email.dto";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import type { AccountStatement } from "@routeflow/types";

const mockBuild = jest.fn();
jest.mock("./account-statement", () => ({
  ...jest.requireActual("./account-statement"),
  buildAccountStatement: (...a: unknown[]) => mockBuild(...a),
}));

/**
 * SA-1078 PR-4 (W-1096): the statement email. Rows E1-E11 (+ S19 for the email route, + the kind registration). Dummy data:
 * Acme Corp on tenant `test`.
 */

const STATEMENT: AccountStatement = {
  asOf: "2026-10-31",
  customer: { id: "cust-1", businessName: "Acme Corp" },
  emailOnFile: null,
  openBalance: 350,
  overdue: 100,
  creditAvailable: 0,
  afterCredit: 350,
  waitingToClear: 0,
  openInvoices: [],
  recentPayments: [],
  recentPaymentsTruncated: false,
  credits: [],
};
const PDF = Buffer.from("%PDF-1.4 statement");
const sec = (key: string, original: number, paid: number, remaining: number) => ({
  key,
  rows: [],
  totals: { original, paid, remaining },
});
/** W-1475 PR-B: the grouped view the email and the page both read (one object, built once). */
const VIEW: any = {
  kind: "OPEN",
  asOf: "2026-10-31",
  grouping: "status",
  sections: [sec("unpaid", 250, 0, 250), sec("not_sent", 100, 0, 100)],
  totalDue: 350,
  overdue: 100,
  overpaid: 0,
};

function arrange(
  over: {
    customerEmail?: string | null;
    customer?: unknown;
    configured?: boolean;
    sendResult?: Record<string, unknown>;
    statement?: Partial<AccountStatement>;
    tenantName?: string | null;
    renderFails?: boolean;
    now?: Date;
  } = {},
) {
  const customer =
    "customer" in over
      ? over.customer
      : {
          id: "cust-1",
          businessName: "Acme Corp",
          email: "customerEmail" in over ? over.customerEmail : "ap@acme.example",
        };
  const findFirst = jest.fn().mockResolvedValue(customer);
  const send = jest.fn().mockResolvedValue(over.sendResult ?? { delivered: true });
  const isEmailConfigured = jest.fn().mockResolvedValue(over.configured ?? true);
  mockBuild.mockReset();
  const statement = { ...STATEMENT, ...over.statement };
  mockBuild.mockResolvedValue(statement);
  const loadTenant = jest
    .fn()
    .mockResolvedValue(
      over.tenantName === null ? null : { businessName: over.tenantName ?? "Test Wholesale" },
    );
  const renderCurrent = over.renderFails
    ? jest.fn().mockRejectedValue(new Error("react-pdf blew up"))
    : jest.fn().mockResolvedValue(PDF);
  const forCustomer = jest.fn().mockResolvedValue(VIEW);
  const prisma = {
    forTenant: () => ({ customer: { findFirst } }),
    getTenantId: () => "tenant-test",
  };
  const deps = {
    prisma,
    emailService: { isEmailConfigured, send },
    statementPdf: { loadTenant, renderCurrent },
    statementView: { forCustomer },
    now: over.now,
  };
  return {
    deps: deps as any,
    findFirst,
    send,
    isEmailConfigured,
    renderCurrent,
    statement,
    forCustomer,
  };
}

describe("sendCustomerStatementEmail (SA-1078 PR-4)", () => {
  it("E1: goes to the on-file address with the PDF attached, and subject, body and PDF come from one build object", async () => {
    const a = arrange();
    const res = await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(res).toEqual({ success: true, sentTo: "ap@acme.example" });
    expect(mockBuild).toHaveBeenCalledTimes(1); // one read
    expect(a.renderCurrent).toHaveBeenCalledTimes(1); // one render
    expect(mockBuild.mock.calls[0][2]).toMatchObject({ staff: false }); // the customer-shaped read
    expect(a.renderCurrent.mock.calls[0][0]).toBe(a.statement); // the page is drawn from that same object
    const sent = a.send.mock.calls[0][0];
    expect(sent.to).toBe("ap@acme.example");
    expect(sent.subject).toBe("Test Wholesale: statement as of Oct 31, 2026"); // SA-C C5
    // W-1163: the send carries the layout spec that makes EmailService dress it in the tenant's look.
    expect(sent.layout).toMatchObject({ heading: "Your statement" });
    expect(sent.attachments).toEqual([
      { filename: expect.stringMatching(/\.pdf$/), content: PDF, contentType: "application/pdf" },
    ]);
    // the body is built from the very statement the PDF was rendered from
    expect(sent.text).toContain("Balance due: $350.00");
    expect(sent.html).toContain("$350.00");
  });

  it("E1b: the customer read asks for THIS customer, through the tenant-scoped client", async () => {
    // the mock returns one fixed customer whatever is asked, so only the argument can prove the read is for `customerId`
    const a = arrange();
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(a.findFirst).toHaveBeenCalledTimes(1);
    expect(a.findFirst.mock.calls[0][0].where).toEqual({ id: "cust-1" });
    await sendCustomerStatementEmail(a.deps, "cust-2");
    expect(a.findFirst.mock.calls[1][0].where).toEqual({ id: "cust-2" });
  });

  it("W-1475: the body prints the rows loadTenant read, and the PDF render gets that same tenant unchanged", async () => {
    const a = arrange();
    const tenant = {
      businessName: "Test Wholesale",
      howToPay: [{ field: "payToName", label: "Pay to", value: "Acme Foods LLC" }],
    };
    a.deps.statementPdf.loadTenant.mockResolvedValue(tenant);
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(a.send.mock.calls[0][0].text).toContain("How to pay\nPay to: Acme Foods LLC");
    expect(a.renderCurrent.mock.calls[0][1]).toBe(tenant);
    const b = arrange(); // the tenant has no remittance fields: nothing printed
    await sendCustomerStatementEmail(b.deps, "cust-1");
    expect(b.send.mock.calls[0][0].text).not.toContain("How to pay");
  });

  it("E2: a typed address wins over the on-file one", async () => {
    const a = arrange();
    const res = await sendCustomerStatementEmail(a.deps, "cust-1", "billing@acme.example");
    expect(res.sentTo).toBe("billing@acme.example");
    expect(a.send.mock.calls[0][0].to).toBe("billing@acme.example");
  });

  it("E3: an import-sentinel address on file is no address (400 with nothing rendered or sent)", async () => {
    const a = arrange({ customerEmail: "ghost@imported.local" });
    await expect(sendCustomerStatementEmail(a.deps, "cust-1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(a.renderCurrent).not.toHaveBeenCalled();
    expect(a.send).not.toHaveBeenCalled();
    // a typed address still goes
    const b = arrange({ customerEmail: "ghost@imported.local" });
    await expect(sendCustomerStatementEmail(b.deps, "cust-1", "ap@acme.example")).resolves.toEqual({
      success: true,
      sentTo: "ap@acme.example",
    });
    // and a typed sentinel is no address either
    const c = arrange({ customerEmail: null });
    await expect(
      sendCustomerStatementEmail(c.deps, "cust-1", "x@placeholder.local"),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("E4: email not set up → EMAIL_NOT_CONFIGURED, nothing rendered", async () => {
    const a = arrange({ configured: false });
    await expect(sendCustomerStatementEmail(a.deps, "cust-1")).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED },
    });
    expect(a.renderCurrent).not.toHaveBeenCalled();
    expect(a.send).not.toHaveBeenCalled();
  });

  it("E5: transport fails → EMAIL_SEND_FAILED carrying the reason", async () => {
    const a = arrange({ sendResult: { delivered: false, error: "550 mailbox full" } });
    await expect(sendCustomerStatementEmail(a.deps, "cust-1")).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.EMAIL_SEND_FAILED },
    });
    const err = await sendCustomerStatementEmail(a.deps, "cust-1").catch((e) => e);
    expect(JSON.stringify(err.response)).toContain("550 mailbox full");
  });

  it("W-1986: a delivered send logs one contact for that customer; a failed send logs none; a log failure is not a send failure", async () => {
    const a = arrange();
    const onSent = jest.fn().mockResolvedValue(undefined);
    await sendCustomerStatementEmail({ ...a.deps, onSent }, "cust-1");
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith("cust-1");
    const failed = arrange({ sendResult: { delivered: false, error: "550" } });
    const never = jest.fn();
    await expect(
      sendCustomerStatementEmail({ ...failed.deps, onSent: never }, "cust-1"),
    ).rejects.toBeDefined();
    expect(never).not.toHaveBeenCalled();
    const broken = jest.fn().mockRejectedValue(new Error("db down"));
    await expect(
      sendCustomerStatementEmail({ ...a.deps, onSent: broken }, "cust-1"),
    ).resolves.toMatchObject({ success: true });
  });

  it("a contact-log failure after a delivered statement returns contactLogFailed: true (W-2126); absent when the log succeeds", async () => {
    const a = arrange();
    const broken = jest.fn().mockRejectedValue(new Error("db down"));
    await expect(
      sendCustomerStatementEmail({ ...a.deps, onSent: broken }, "cust-1"),
    ).resolves.toMatchObject({ success: true, contactLogFailed: true });
    const ok = await sendCustomerStatementEmail(
      { ...a.deps, onSent: jest.fn().mockResolvedValue({}) },
      "cust-1",
    );
    expect(ok).not.toHaveProperty("contactLogFailed");
  });

  it("W-1986: the service logs an EMAIL contact 'Statement emailed' as the sending user, in the customer's tenant path", async () => {
    const a = arrange();
    const logContact = jest.fn().mockResolvedValue({});
    const svc = new CustomerStatementEmailService(
      a.deps.prisma,
      a.deps.emailService,
      a.deps.statementPdf,
      a.deps.statementView,
      { logContact } as never,
    );
    await svc.send("cust-1", undefined, {}, "u1");
    expect(logContact).toHaveBeenCalledWith("u1", {
      customerId: "cust-1",
      channel: "EMAIL",
      note: "Statement emailed",
    });
  });

  it("E6: the delivery row is a CUSTOMER_STATEMENT on the Customer entity for the tenant", async () => {
    const a = arrange();
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(a.send.mock.calls[0][0].delivery).toEqual({
      tenantId: "tenant-test",
      kind: "CUSTOMER_STATEMENT",
      entityType: "Customer",
      entityId: "cust-1",
    });
    expect(EMAIL_KINDS).toContain("CUSTOMER_STATEMENT");
    expect(EMAIL_KIND_AUDIENCE.CUSTOMER_STATEMENT).toBe("tenant");
  });

  it("E7: a tenant SMTP fallback still sends, and the warning and From address are returned", async () => {
    const a = arrange({
      sendResult: {
        delivered: true,
        smtpFallbackReason: "Your SMTP login was refused.",
        fromAddress: "noreply@routeflow.example",
      },
    });
    const res = await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(res).toEqual({
      success: true,
      sentTo: "ap@acme.example",
      warning: "Your SMTP login was refused.",
      fromAddress: "noreply@routeflow.example",
    });
  });

  it("E8: $0 owed says so in the body (and still sends)", async () => {
    const a = arrange({ statement: { openBalance: 0, overdue: 0, afterCredit: 0 } });
    a.forCustomer.mockResolvedValue({ ...VIEW, sections: [], totalDue: 0, overdue: 0 });
    await sendCustomerStatementEmail(a.deps, "cust-1");
    const sent = a.send.mock.calls[0][0];
    expect(sent.text).toContain("You have no open balance as of Oct 31, 2026.");
    expect(sent.text).not.toContain("Balance due:");
  });

  it("E12: one clock — the read, the page's stamp, the subject and the body all read the same instant", async () => {
    const now = new Date("2026-11-01T04:30:00.000Z"); // Oct 31 evening in Chicago
    const a = arrange({ now });
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(mockBuild.mock.calls[0][2]).toEqual({ staff: false, now });
    expect(a.renderCurrent.mock.calls[0][2]).toBe(now);
    expect(a.send.mock.calls[0][0].subject).toContain("as of Oct 31, 2026");
  });

  it("E13: the attachment is the rendered buffer itself — storage is never read back", async () => {
    const a = arrange();
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(a.send.mock.calls[0][0].attachments[0].content).toBe(PDF);
    expect(a.deps.statementPdf.download).toBeUndefined();
    expect(a.deps.storage).toBeUndefined();
  });

  it("E14 (SA-1078 A-8): a render that throws rejects with its own error (a 500), sends nothing and writes no delivery row", async () => {
    const a = arrange({ renderFails: true });
    await expect(sendCustomerStatementEmail(a.deps, "cust-1")).rejects.toThrow("react-pdf blew up");
    // the send, which carries the delivery row, is never reached: the body says the PDF is attached
    expect(a.send).not.toHaveBeenCalled();
  });

  it('E17: a removed customer is a 409 "Restore the customer first": nothing rendered, sent or recorded, on-file or typed address (SA-1078 A-7)', async () => {
    const removed = {
      id: "cust-1",
      businessName: "Acme Corp",
      email: "ap@acme.example",
      deletedAt: new Date(),
    };
    for (const typed of [undefined, "billing@acme.example"]) {
      const a = arrange({ customer: removed });
      await expect(sendCustomerStatementEmail(a.deps, "cust-1", typed)).rejects.toMatchObject({
        status: 409,
        message: "Restore the customer first",
      });
      expect(a.isEmailConfigured).not.toHaveBeenCalled();
      expect(a.renderCurrent).not.toHaveBeenCalled();
      expect(a.send).not.toHaveBeenCalled();
    }
  });

  it("E17b: the read selects deletedAt, and a customer that is not removed still sends", async () => {
    const a = arrange({
      customer: {
        id: "cust-1",
        businessName: "Acme Corp",
        email: "ap@acme.example",
        deletedAt: null,
      },
    });
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(a.findFirst.mock.calls[0][0].select).toMatchObject({ deletedAt: true });
    expect(a.send).toHaveBeenCalledTimes(1);
  });

  it("W-3827: the mailed statement reads the customer number", async () => {
    const a = arrange();
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(a.findFirst.mock.calls[0][0].select).toMatchObject({ customerNumber: true });
  });

  it("a customer the tenant does not have is a 404 before anything else", async () => {
    const a = arrange({ customer: null });
    await expect(sendCustomerStatementEmail(a.deps, "nope")).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(a.isEmailConfigured).not.toHaveBeenCalled();
    expect(a.renderCurrent).not.toHaveBeenCalled();
  });
});

describe("buildStatementEmail (SA-1078 PR-4, W-1475 PR-B words)", () => {
  it("PB7: SA-C's subject (C5), the heading first, Balance due, Overdue, and each section's own total", () => {
    const m = buildStatementEmail(STATEMENT, "Test Wholesale", VIEW);
    expect(m.subject).toBe("Test Wholesale: statement as of Oct 31, 2026");
    expect(m.text.split("\n")).toEqual([
      "Statement as of Oct 31, 2026",
      "Balance due: $350.00",
      "Overdue: $100.00",
      "Unpaid total: $250.00",
      "Not sent yet total: $100.00",
      "The PDF is attached. Reply to this email with any questions.",
    ]);
  });

  it("PB8: every section key prints its C1 name in the email, for both groupings", () => {
    const keys = [
      [
        "status",
        ["unpaid", "partly_paid", "not_sent", "paid"],
        ["Unpaid", "Partly paid", "Not sent yet", "Paid"],
      ],
      [
        "aging",
        ["current", "b1", "b2", "b3", "b4", "not_sent"],
        ["Current", "1-30 days", "31-60 days", "61-90 days", "Over 90 days", "Not sent yet"],
      ],
    ] as const;
    for (const [grouping, ks, names] of keys) {
      const v = { ...VIEW, grouping, sections: ks.map((k) => sec(k, 10, 0, 10)), totalDue: 60 };
      const text = buildStatementEmail(STATEMENT, "Test Wholesale", v).text;
      for (const n of names) expect(text).toContain(`${n} total: $10.00`);
    }
  });

  it("no balance: the plain no-balance line, no section lines", () => {
    const v = { ...VIEW, sections: [], totalDue: 0, overdue: 0 };
    const m = buildStatementEmail(
      { ...STATEMENT, openBalance: 0, overdue: 0 },
      "Test Wholesale",
      v,
    );
    expect(m.text).toBe(
      "Statement as of Oct 31, 2026\nYou have no open balance as of Oct 31, 2026.\nThe PDF is attached. Reply to this email with any questions.",
    );
  });

  it("W-1475: the how-to-pay rows print before the PDF line, as the PDF words them; none, no block", () => {
    const rows = [
      { field: "payToName", label: "Pay to", value: "Acme Foods LLC" },
      { field: "notes", label: null, value: "Thank you" },
    ] as any;
    const withRows = buildStatementEmail(STATEMENT, "Test Wholesale", VIEW, rows);
    expect(withRows.text).toContain(
      "How to pay\nPay to: Acme Foods LLC\nThank you\nThe PDF is attached.",
    );
    expect(withRows.html).toContain("Acme Foods LLC");
    const without = buildStatementEmail(STATEMENT, "Test Wholesale", VIEW);
    expect(buildStatementEmail(STATEMENT, "Test Wholesale", VIEW, []).text).toBe(without.text);
    expect(without.text).not.toContain("How to pay");
  });

  it("W-1475: a multi-line value keeps its line breaks in the HTML and markup in it is escaped", () => {
    const rows = [
      {
        field: "mailingAddress",
        label: "Mailing address (for checks)",
        value: "PO Box 1\n<b>Dock 2</b>",
      },
    ] as any;
    const html = buildStatementEmail(STATEMENT, "Test Wholesale", VIEW, rows).html;
    expect(html).toContain("PO Box 1<br/>&lt;b&gt;Dock 2&lt;/b&gt;");
    expect(html).not.toContain("<b>");
  });

  it("falls back to a plain subject when the business has no name on file", () => {
    expect(buildStatementEmail(STATEMENT, null, VIEW).subject).toBe("Statement as of Oct 31, 2026");
  });

  it("a business name with markup goes in the subject only; the HTML body never carries it", () => {
    const m = buildStatementEmail(STATEMENT, `<script>alert("x")</script>`, VIEW);
    expect(m.subject).toBe(`<script>alert("x")</script>: statement as of Oct 31, 2026`);
    expect(m.html).not.toContain("script");
    expect(m.text).not.toContain("script");
  });

  it("the PDF's file name is SA-C's, and names the customer's day, not the clock", () => {
    expect(buildStatementEmail(STATEMENT, "Test Wholesale", VIEW).pdfFilename).toBe(
      "statement-as-of-2026-10-31.pdf",
    );
  });

  it("PB9: the page, the subject and the body are one view, built once with the one clock", async () => {
    const now = new Date("2026-11-01T04:30:00.000Z");
    const a = arrange({ now });
    await sendCustomerStatementEmail(a.deps, "cust-1");
    expect(a.forCustomer).toHaveBeenCalledTimes(1);
    expect(a.forCustomer).toHaveBeenCalledWith("cust-1", {}, now);
    expect(a.renderCurrent.mock.calls[0][3]).toBe(VIEW);
  });
});

describe("POST /customers/:id/account-statement/email (SA-1078 PR-4)", () => {
  it("S19: the route is OPERATOR-only (a DRIVER or CUSTOMER role is refused)", () => {
    const roles = Reflect.getMetadata(
      ROLES_KEY,
      CustomersController.prototype.sendAccountStatementEmail,
    );
    expect(roles).toEqual(["OPERATOR"]);
  });

  it("E11: a bad address is a 400 from the DTO, before any render", async () => {
    const bad = plainToInstance(SendStatementEmailDto, { email: "not-an-address" });
    expect((await validate(bad)).length).toBeGreaterThan(0);
    const long = plainToInstance(SendStatementEmailDto, {
      email: `${"a".repeat(250)}@acme.example`,
    });
    expect((await validate(long)).length).toBeGreaterThan(0);
    const ok = plainToInstance(SendStatementEmailDto, { email: "ap@acme.example" });
    expect(await validate(ok)).toHaveLength(0);
    const none = plainToInstance(SendStatementEmailDto, {});
    expect(await validate(none)).toHaveLength(0);
  });
});

describe("W-1989: the email follows the statement's options", () => {
  const ACTIVITY: any = {
    kind: "ACTIVITY",
    from: "2026-10-01",
    to: "2026-10-31",
    grouping: "status",
    sections: [sec("open_before", 350, 0, 350)],
    totalDue: 350,
    overdue: 100,
    overpaid: 0,
    ledger: { opening: 300, closing: 350, lines: [] },
  };

  it("an activity statement: the period in the subject, the first line and the file name (SA-C C5)", () => {
    const m = buildStatementEmail(STATEMENT, "Test Wholesale", ACTIVITY);
    expect(m.subject).toBe("Test Wholesale: statement for Oct 1, 2026 to Oct 31, 2026");
    expect(m.pdfFilename).toBe("statement-2026-10-01-to-2026-10-31.pdf");
    expect(m.text.split("\n")).toEqual([
      "Statement for Oct 1, 2026 to Oct 31, 2026",
      "Balance due: $350.00",
      "Overdue: $100.00",
      "Opening balance on Oct 1, 2026: $300.00",
      "Closing balance on Oct 31, 2026: $350.00",
      "Open from before Oct 1, 2026 total: $350.00",
      "The PDF is attached. Reply to this email with any questions.",
    ]);
    expect(buildStatementEmail(STATEMENT, null, ACTIVITY).subject).toBe(
      "Statement for Oct 1, 2026 to Oct 31, 2026",
    );
  });

  it("C1: the settled section total reads 'Paid in this period total' under the aging grouping, 'Paid total' under status", () => {
    const withPaid = (grouping: string) => ({
      ...ACTIVITY,
      grouping,
      sections: [sec("paid", 50, 50, 0)],
    });
    expect(buildStatementEmail(STATEMENT, null, withPaid("aging")).text).toContain(
      "Paid in this period total: $0.00",
    );
    expect(buildStatementEmail(STATEMENT, null, withPaid("status")).text).toContain(
      "Paid total: $0.00",
    );
  });

  it("a period with nothing owed still says the period and its opening and closing", () => {
    const quiet = { ...ACTIVITY, sections: [], totalDue: 0, overdue: 0 };
    expect(buildStatementEmail(STATEMENT, "Test Wholesale", quiet).text).toContain(
      "Closing balance on Oct 31, 2026: $350.00",
    );
  });

  it("the send hands the body's options (and only them) to the view; the view's own refusal stops the send", async () => {
    const a = arrange();
    a.forCustomer.mockResolvedValue(ACTIVITY);
    await sendCustomerStatementEmail(a.deps, "cust-1", undefined, {
      email: "x@acme.example",
      kind: "ACTIVITY",
      from: "2026-10-01",
      to: "2026-10-31",
    } as any);
    expect(a.forCustomer.mock.calls[0][1]).toEqual({
      kind: "ACTIVITY",
      from: "2026-10-01",
      to: "2026-10-31",
    });
    expect(a.send.mock.calls[0][0].attachments[0].filename).toBe(
      "statement-2026-10-01-to-2026-10-31.pdf",
    );
    const bad = arrange();
    bad.forCustomer.mockRejectedValue(
      new BadRequestException({ code: "STATEMENT_RANGE_INVERTED" }),
    );
    await expect(
      sendCustomerStatementEmail(bad.deps, "cust-1", undefined, {
        kind: "ACTIVITY",
        from: "2026-10-31",
        to: "2026-10-01",
      }),
    ).rejects.toMatchObject({ response: { code: "STATEMENT_RANGE_INVERTED" } });
    expect(bad.send).not.toHaveBeenCalled();
  });

  it("the body DTO takes the four options and validates them like the query", async () => {
    const ok = plainToInstance(SendStatementEmailDto, {
      kind: "ACTIVITY",
      from: "2026-10-01",
      to: "2026-10-31",
    });
    expect(await validate(ok)).toEqual([]);
    const bad = plainToInstance(SendStatementEmailDto, { from: "10/01/2026" });
    expect((await validate(bad)).map((e) => e.property)).toEqual(["from"]);
  });
});
