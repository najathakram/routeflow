// Prevent Jest from traversing ESM-only dependencies (mirrors invoices.service.draft-payment.spec.ts).
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => unknown) => ({
    acquired: true,
    value: await fn(),
  })),
}));

import * as fs from "fs";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import * as path from "path";
import * as ts from "typescript";
import { Test, TestingModule } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { NumberingService } from "../import/numbering.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { paymentRefusal, standalonePaymentRefusal } from "./invoice-send-guard";

/**
 * SA-1299 P4 (B1396, Tier 1): money lands only on an issued invoice. ONE refusal (`paymentRefusal`) serves every
 * caller of `writeInvoicePayment` (the staff route, the counter tender, the pickup hand-over) and the standalone
 * writer; STRIPE_SETTLE keeps its one exemption. Each refusal is the coded 400 INVOICE_NOT_PAYABLE with a `reason`,
 * and nothing is written. Its own file: invoices.service.spec.ts is at its size-ratchet ceiling.
 */
describe("InvoicesService: B1396 a payment never lands on an invoice that is not payable", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        { provide: EmailService, useValue: { sendInvoice: jest.fn() } },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: { get: jest.fn(), getAll: jest.fn().mockResolvedValue({}), set: jest.fn() },
        },
        {
          provide: RegulatedLedgerService,
          useValue: {
            writeSaleEntries: jest.fn(),
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          },
        },
        {
          provide: CreditNotesService,
          useValue: { autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0 }) },
        },
        { provide: MessagingService, useValue: { notify: jest.fn(), notifyEvent: jest.fn() } },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
      ],
    }).compile();
    service = module.get(InvoicesService);
    prisma.paymentCounter.upsert.mockResolvedValue({ id: "test-tenant", next: 3 } as any);
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => ({
      id: "pay-1",
      ...data,
    }));
    // The staff writer reads inside tenantTransaction with a raw lock first.
    prisma.tenantTransaction.mockImplementation(async (fn: any) =>
      fn({ ...(prisma.forTenant() as any), $executeRaw: jest.fn().mockResolvedValue(0) }),
    );
  });

  const NOT_PAYABLE = ["DRAFT", "VOID", "WRITTEN_OFF"] as const;
  const refusedWith = (reason: string) =>
    expect.objectContaining({
      response: expect.objectContaining({ code: "INVOICE_NOT_PAYABLE", reason }),
    });
  const nothingWritten = () => {
    expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.advancePayment.create).not.toHaveBeenCalled();
  };

  it("the code is in the shared list under its own name", () => {
    expect(API_ERROR_CODES.INVOICE_NOT_PAYABLE).toBe("INVOICE_NOT_PAYABLE");
  });

  describe("paymentRefusal is the one decision", () => {
    it.each(NOT_PAYABLE)("%s is refused with its own reason", (s) => {
      expect(paymentRefusal(s as InvoiceStatus)).toBe(s);
    });
    it.each(["SENT", "VIEWED", "PARTIAL", "OVERDUE", "PAID"])("%s is payable", (s) => {
      expect(paymentRefusal(s as InvoiceStatus)).toBeNull();
    });
    it("standalonePaymentRefusal adds only the STRIPE_SETTLE exemption for a DRAFT", () => {
      expect(standalonePaymentRefusal(InvoiceStatus.DRAFT, "STAFF_ALLOCATION")).toBe("DRAFT");
      expect(standalonePaymentRefusal(InvoiceStatus.DRAFT, "STRIPE_SETTLE")).toBeNull();
      expect(standalonePaymentRefusal(InvoiceStatus.VOID, "STRIPE_SETTLE")).toBe("VOID");
      expect(standalonePaymentRefusal(InvoiceStatus.WRITTEN_OFF, "STRIPE_SETTLE")).toBe(
        "WRITTEN_OFF",
      );
    });
  });

  describe("(a, b) the staff route, counter tender and pickup writer: recordPayment", () => {
    it.each(NOT_PAYABLE)("a %s invoice: coded 400 with the reason, zero writes", async (status) => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        status,
        total: 100,
        orderId: null,
        payments: [],
      } as any);
      const err: any = await service
        .recordPayment("inv-1", { amount: 20, method: "CASH" } as any, { by: TEST_RECORDER })
        .catch((e: unknown) => e);
      expect(err).toEqual(refusedWith(status));
      expect(err.getStatus()).toBe(400);
      nothingWritten();
    });
  });

  describe("(a, b) the standalone writer", () => {
    const alloc = {
      customerId: "cust-1",
      method: "CASH",
      totalAmount: 100,
      status: "PAID",
      allocations: [{ invoiceId: "inv-1", amount: 100 }],
    } as any;
    const invoiceIs = (status: string) =>
      prisma.invoice.findFirst.mockResolvedValue({
        id: "inv-1",
        status,
        total: 100,
        dueDate: null,
        payments: [],
      } as any);

    it.each(NOT_PAYABLE)("a %s invoice: coded 400 with the reason, zero writes", async (status) => {
      invoiceIs(status);
      const err: any = await service
        .recordStandalonePayment(alloc, {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
        })
        .catch((e: unknown) => e);
      expect(err).toEqual(refusedWith(status));
      expect(err.getStatus()).toBe(400);
      nothingWritten();
    });

    it("control: STRIPE_SETTLE onto a DRAFT invoice still records PAID (the processor already took the money)", async () => {
      invoiceIs("DRAFT");
      await service.recordStandalonePayment(alloc, {
        ...({
          source: "STRIPE_SETTLE",
          allocationCheck: "SEEN_MATCHES",
        } as any),
        by: TEST_RECORDER,
      });
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
    });

    it("control: a SENT invoice takes the payment", async () => {
      invoiceIs("SENT");
      await service.recordStandalonePayment(alloc, {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
      });
      expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
    });
  });
});

/**
 * Inventory pins (class, not instance): the refusal has ONE copy, both writers throw through the one builder, and
 * only the known callers reach `writeInvoicePayment`, so a new payment path cannot skip the helper silently.
 */
describe("B1396 inventory: every invoice payment writer goes through the one refusal", () => {
  const apiSrc = path.join(__dirname, "..");
  const src = (rel: string) => fs.readFileSync(path.join(apiSrc, rel), "utf8");
  const service = src("invoices/invoices.service.ts");
  // hygiene C1b: moved to invoice-payments.ts (the writeInvoicePayment body; the service delegates)
  const payments = src("invoices/invoice-payments.ts");
  const guard = src("invoices/invoice-send-guard.ts");

  it("writeInvoicePayment refuses through assertPayable, before the review gate and any write", () => {
    const body = payments.slice(payments.indexOf("export async function writeInvoicePayment("));
    const at = body.indexOf("assertPayable(inv.status)");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(body.indexOf("assertOrderReviewed"));
    expect(at).toBeLessThan(body.indexOf("createPaymentRowInTx("));
  });

  it("the standalone writer refuses through assertStandalonePayable, before any write", () => {
    const writer = src("invoices/standalone-payment-writer.ts");
    const at = writer.indexOf("assertStandalonePayable(invoice.status");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(writer.indexOf("assertUnconfirmedAllocationFits(", at));
  });

  it("the service has no refusal of its own: no status compare, no hand-built message", () => {
    for (const text of [service, payments, src("invoices/standalone-payment-writer.ts")]) {
      expect(text).not.toMatch(/paymentRefusal\(|standalonePaymentRefusal\(/);
      expect(text).not.toMatch(/Cannot record payment on/);
      expect(text).not.toMatch(/is \$\{refused\}/);
    }
  });

  it("both asserts and the standalone refusal delegate to paymentRefusal: one copy of the rule", () => {
    const fn = guard.slice(guard.indexOf("export function standalonePaymentRefusal"));
    expect(fn.slice(0, fn.indexOf("\n}"))).toMatch(/return paymentRefusal\(status\)/);
    const assertFn = guard.slice(guard.indexOf("export function assertPayable"));
    expect(assertFn.slice(0, assertFn.indexOf("\n}"))).toMatch(/paymentRefusal\(status\)/);
    // the rule itself (which statuses refuse) is written once, in paymentRefusal
    expect(guard.match(/InvoiceStatus\.WRITTEN_OFF\) return/g)).toHaveLength(1);
  });

  /**
   * W-1446 (SA-1326): the pin is repo-wide. Every `invoicePayment.create` / `createMany` / `upsert` in apps/api/src either runs
   * after `assertPayable` / `assertStandalonePayable` in its own method, or is listed here with its reason. A new payment writer
   * that is neither guarded nor listed goes red (the ledger writer, which this pin could not see, was the gap).
   */
  const UNGUARDED_PAYMENT_CREATES: Record<string, string> = {
    "credit-notes/credit-notes.service.ts#applyCreditInTx":
      "a credit application: statusFromPayments keeps a DRAFT as DRAFT, so it never pays one to PAID",
    "import/import.service.ts#importInvoices":
      "the history import writes imported payments with their imported invoice (out of scope, SA-1326)",
    "import/import.service.ts#importPayments":
      "the history import's payment file (out of scope, SA-1326)",
    // W-1503 A4: moved from InvoicesService.recordDeliveryPaymentInTx
    "invoices/delivery-payment-writer.ts#recordDeliveryPayment":
      "the delivery writer's ruled issue-first path: it issues a DRAFT to SENT, then pays",
    "invoices/own-credit.ts#drawCreditsInTx":
      "W-2591: a credit application inside an invoice edit, whose caller returns before it on a DRAFT, VOID or WRITTEN_OFF invoice; W-3626 1b: the Send after the Unvoid of a voided sale",
    "returns/cash-on-older-invoice.ts#payFromOlderInvoiceInTx":
      "W-3361: pays the invoice for paid-out credit, written as SENT by the same transaction",
  };
  // K2a PR-2 extra item: a door call is scoped by the TypeScript AST, not a regex. Its function is the OUTERMOST named
  // function-like node around it (a function, a class or object-literal method, or an arrow or function expression bound
  // to a const or a property; an anonymous callback is skipped), so an arrow const, an object-literal method or a 4-space
  // member can never borrow the assertPayable of a guarded function declared above it, and an inner helper never splits
  // its host. Module-level code has no function and reads "<top>".
  const nameOfFn = (n: ts.Node): string | undefined => {
    if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) return n.name?.getText();
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      const p = n.parent;
      if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))
        return p.name.getText();
    }
    return undefined;
  };
  const isFn = (n: ts.Node) =>
    ts.isFunctionDeclaration(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n);
  /**
   * Every named function-like node of a file, and for each `createPaymentRowInTx(` call its outermost named function and
   * whether an `assertPayable(` / `assertStandalonePayable(` CALL NODE precedes it inside that function. Comments never count
   * (the AST has no call in a comment), and a nested function that does not enclose the door call lends nothing: only an
   * assert whose every function between it and the host also holds the door call counts.
   */
  const scan = (text: string) => {
    const sf = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
    const declared = new Set<string>();
    const doorCalls: ts.CallExpression[] = [];
    const asserts: ts.CallExpression[] = [];
    const isCallTo = (n: ts.Node, re: RegExp): n is ts.CallExpression =>
      ts.isCallExpression(n) && ts.isIdentifier(n.expression) && re.test(n.expression.text);
    const visit = (n: ts.Node) => {
      if (isFn(n) && nameOfFn(n)) declared.add(nameOfFn(n) as string);
      if (isCallTo(n, /^createPaymentRowInTx$/)) doorCalls.push(n);
      if (isCallTo(n, /^assert(?:Standalone)?Payable$/)) asserts.push(n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    const contains = (outer: ts.Node, inner: ts.Node) =>
      outer.getStart() <= inner.getStart() && inner.getEnd() <= outer.getEnd();
    const calls = doorCalls.map((n) => {
      let host: ts.Node | undefined;
      for (let a: ts.Node | undefined = n.parent; a; a = a.parent)
        if (isFn(a) && nameOfFn(a)) host = a;
      const guarded =
        !!host &&
        asserts.some((g) => {
          if (g.getStart() >= n.getStart() || !contains(host as ts.Node, g)) return false;
          for (let a: ts.Node | undefined = g.parent; a && a !== host; a = a.parent)
            if (isFn(a) && !contains(a, n)) return false; // a sibling helper's guard guards nothing here
          return true;
        });
      return { name: host ? (nameOfFn(host) as string) : "<top>", guarded };
    });
    return { declared, calls };
  };
  const nonSpecSources = (): { rel: string; text: string }[] => {
    const out: { rel: string; text: string }[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== "testing") walk(p);
        } else if (/\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name)) {
          out.push({
            rel: path.relative(apiSrc, p).replace(/\\/g, "/"),
            text: fs.readFileSync(p, "utf8"),
          });
        }
      }
    };
    walk(apiSrc);
    return out;
  };
  /** Every `createPaymentRowInTx(` call (the door's own file aside): its file#function key and whether `assertPayable` precedes it there. */
  const doorCalls = () => {
    const calls: { key: string; guarded: boolean }[] = [];
    for (const { rel, text } of nonSpecSources()) {
      if (rel === "invoices/payment-row-writer.ts") continue; // the door itself: pinned by name below
      for (const c of scan(text).calls) calls.push({ key: `${rel}#${c.name}`, guarded: c.guarded });
    }
    return calls;
  };

  it("W-1446: every createPaymentRowInTx call is preceded by assertPayable in its own function, or sits in a function on the named allow-list", () => {
    const unguarded = doorCalls()
      .filter((c) => !c.guarded && !(c.key in UNGUARDED_PAYMENT_CREATES))
      .map((c) => c.key);
    expect(unguarded).toEqual([]);
  });

  it("W-1503 K2a: payment-row-writer.ts holds the only invoicePayment create in apps/api/src (non-spec)", () => {
    const raw = /\binvoicePayment\s*\.\s*(create|createMany|upsert)\s*\(/;
    const holders = nonSpecSources()
      .filter(({ text }) => raw.test(text))
      .map(({ rel }) => rel);
    expect(holders).toEqual(["invoices/payment-row-writer.ts"]);
  });

  it("the allow-list never outlives a site: each key's function is still declared, and still calls the door", () => {
    const sources = new Map(nonSpecSources().map((x) => [x.rel, x.text] as const));
    const calling = new Set(doorCalls().map((c) => c.key));
    for (const key of Object.keys(UNGUARDED_PAYMENT_CREATES)) {
      const [rel, fn] = key.split("#");
      const text = sources.get(rel);
      expect(text).toBeDefined();
      // (1) the function is still declared in that file
      expect(scan(text ?? "").declared.has(fn)).toBe(true);
      // (3) and it still holds at least one door call
      expect(calling.has(key)).toBe(true);
    }
  });

  it("W-1503 K2a: the door's own create is pinned by name: exactly one, after the recorder refusal (its callers are the guarded sites above)", () => {
    const door = src("invoices/payment-row-writer.ts");
    const fn = door.slice(door.indexOf("export async function createPaymentRowInTx("));
    expect(door.match(/\binvoicePayment\s*\.\s*create\s*\(/g)).toHaveLength(1);
    const refusal = fn.indexOf("assertRecorder(by)");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(fn.indexOf("invoicePayment.create("));
  });

  it("W-1446: the ledger writer refuses through assertPayable on the LOCKED row, before any write, with no copy of its own", () => {
    const bk = src("bookkeeping/bookkeeping.service.ts");
    const body = bk.slice(bk.indexOf("private async writeLedgerPayment("));
    const end = body.indexOf("\n  }\n");
    const fn = body.slice(0, end);
    const at = fn.indexOf("assertPayable(inv.status)");
    expect(at).toBeGreaterThan(fn.indexOf("lockInvoicesForPayment(tx"));
    expect(at).toBeLessThan(fn.indexOf("assertOrderReviewed"));
    expect(at).toBeLessThan(fn.indexOf("createPaymentRowInTx("));
    expect(fn).toMatch(/statusFromPayments\(/); // one status rule for every writer
    expect(fn).not.toMatch(/Cannot record a payment on a/);
    expect(fn).not.toMatch(/writeIssueDisplayUnits|writeIssueBaseLabels|resolveIssueDisplayUnits/);
  });

  it("only the staff route, the counter tender and the pickup hand-over call recordPayment", () => {
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== "testing") walk(p);
        } else if (/\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name)) {
          if (/\b(invoices|invoicesService)\.recordPayment\(/.test(fs.readFileSync(p, "utf8")))
            callers.push(path.relative(apiSrc, p).replace(/\\/g, "/"));
        }
      }
    };
    walk(apiSrc);
    expect(callers.sort()).toEqual([
      "invoices/invoices.controller.ts",
      "orders/counter-sale/counter-sale.service.ts",
      "orders/counter-sale/pickup-complete.service.ts",
    ]);
  });

  it("green guards: the counter sale and the pickup hand-over issue every invoice BEFORE they record payment", () => {
    const counter = src("orders/counter-sale/counter-sale.service.ts");
    expect(counter.indexOf("this.orders.createSale(")).toBeGreaterThan(-1);
    expect(counter.indexOf("this.orders.createSale(")).toBeLessThan(
      counter.indexOf("this.invoices.recordPayment("),
    );
    expect(counter).toMatch(/deliveredNow: true/);
    const pickup = src("orders/counter-sale/pickup-complete.service.ts");
    expect(pickup.indexOf("this.invoices.send(inv.id")).toBeGreaterThan(-1);
    expect(pickup.indexOf("this.invoices.send(inv.id")).toBeLessThan(
      pickup.indexOf("this.invoices.recordPayment("),
    );
  });
});
