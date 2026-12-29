// `@LeaderCron` wraps every tick in a Postgres advisory lock; these specs call the tick directly (no database).
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));
jest.mock("../receivables/receivables-reader", () => ({ readReceivables: jest.fn() }));

import { DUE_ALERT_OFFSET_VALUES as SHARED_VALUES, PREF } from "@routeflow/types";
import { INVOICES_AND_PAYMENTS, INVOICES_ONLY } from "../auth/access/invoices-only";
import { DUE_ALERT_OFFSET_VALUES } from "../policy/policy-registry";
import { readReceivables } from "../receivables/receivables-reader";
import { DueAlertService } from "./due-alert.service";
import {
  DUE_ALERT_OFFSETS,
  DUE_ALERT_PRESETS,
  DUE_DIGEST_PREF_KEY,
  daysFromDue,
  selectDueAlertRows,
} from "./due-alert-rules";

const read = readReceivables as jest.Mock;

// 2026-09-16T11:30:00Z = 07:30 America/New_York (EDT): inside the 07:00 tenant-local hour. Tenant day 2026-09-16.
const AT_SEVEN_LOCAL = new Date("2026-09-16T11:30:00.000Z");
const AT_FIVE_LOCAL = new Date("2026-09-16T09:30:00.000Z");

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const row = (over: Record<string, unknown> = {}) => ({
  invoiceId: "i1",
  invoiceNumber: "INV-1",
  customerId: "c1",
  kind: "OWED",
  balance: 100,
  dueDate: day("2026-09-16"),
  ...over,
});

function make(
  data: {
    preset?: string;
    rows?: any[];
    already?: boolean;
    users?: any[];
    optOuts?: any[];
    tenants?: any[];
  } = {},
) {
  const tdb = {
    customer: { findMany: jest.fn().mockResolvedValue([{ id: "c1", businessName: "Acme Foods" }]) },
    user: {
      findMany: jest.fn().mockResolvedValue(data.users ?? [{ id: "u1", email: "boss@acme.test" }]),
    },
    userPreference: { findMany: jest.fn().mockResolvedValue(data.optOuts ?? []) },
    emailDelivery: {
      findFirst: jest.fn().mockResolvedValue(data.already ? { id: "d1" } : null),
    },
  };
  const prisma = {
    forSystem: jest.fn((_r: string, fn: (db: unknown) => Promise<unknown>) =>
      fn({
        tenant: {
          findMany: jest.fn().mockResolvedValue(
            data.tenants ?? [
              {
                id: "t1",
                config: { businessName: "Acme Wholesale" },
              },
            ],
          ),
        },
      }),
    ),
    forTenant: jest.fn(() => tdb),
    // the ONE zone reader (tenantTimeZone): the tenant's own config row, read per tenant
    getTenantId: jest.fn(() => null),
    tenantConfig: {
      findUnique: jest.fn().mockResolvedValue({ timezone: "America/New_York" }),
    },
  } as any;
  const tenantCtx = { run: jest.fn((_id: string, fn: () => unknown) => fn()) } as any;
  const policies = { resolve: jest.fn().mockResolvedValue(data.preset ?? "standard") } as any;
  const email = {
    sendInvoiceDueDigest: jest.fn().mockResolvedValue({ delivered: true, transport: "smtp" }),
  } as any;
  read.mockReset();
  read.mockResolvedValue({ rows: data.rows ?? [row()], summary: {} });
  return {
    svc: new DueAlertService(prisma, tenantCtx, policies, email),
    prisma,
    tdb,
    email,
    policies,
    tenantCtx,
  };
}

describe("due-alert-rules", () => {
  it("counts signed days from the due day", () => {
    expect(daysFromDue("2026-09-16", day("2026-09-19"))).toBe(-3);
    expect(daysFromDue("2026-09-16", day("2026-09-16"))).toBe(0);
    expect(daysFromDue("2026-09-16", day("2026-09-09"))).toBe(7);
  });

  // W-2349: the api never value-imports @routeflow/types at runtime, so its copies are pinned to the shared ones.
  it("the opt-out key and the cadence list equal the shared ones web writes and offers", () => {
    expect(DUE_DIGEST_PREF_KEY).toBe(PREF.invoiceDueDigestEnabled);
    expect([...DUE_ALERT_PRESETS]).toEqual([...SHARED_VALUES]);
    expect([...DUE_ALERT_OFFSET_VALUES]).toEqual([...SHARED_VALUES]);
  });

  it("maps presets to offsets, off to none", () => {
    expect(DUE_ALERT_OFFSETS.off).toEqual([]);
    expect(DUE_ALERT_OFFSETS.standard).toEqual([-3, 0, 1, 7]);
  });

  it("keeps only owing rows whose offset is in the preset", () => {
    const rows = [
      row({ invoiceId: "a", dueDate: day("2026-09-19") }), // -3
      row({ invoiceId: "b", dueDate: day("2026-09-17") }), // -1: not an offset
      row({ invoiceId: "c", dueDate: day("2026-09-15") }), // +1
      row({ invoiceId: "d", dueDate: day("2026-09-16"), balance: 0 }), // paid
      row({ invoiceId: "e", dueDate: day("2026-09-16"), kind: "OTHER_DRAFT" }),
      row({ invoiceId: "f", dueDate: null }),
    ] as any[];
    const out = selectDueAlertRows(rows, "2026-09-16", DUE_ALERT_OFFSETS.standard);
    expect(out.map((r) => [r.invoiceId, r.offset])).toEqual([
      ["a", -3],
      ["c", 1],
    ]);
  });
});

describe("DueAlertService", () => {
  it("sends one digest to each admin at tenant-local 07:00 when an invoice sits on an offset", async () => {
    const { svc, email, tdb, tenantCtx } = make();
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(tenantCtx.run).toHaveBeenCalledWith("t1", expect.any(Function));
    expect(read).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: "t1", zone: "America/New_York", tenantContext: null }),
    );
    expect(tdb.user.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: "t1" });
    expect(email.sendInvoiceDueDigest).toHaveBeenCalledTimes(1);
    expect(email.sendInvoiceDueDigest).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "t1",
        to: "boss@acme.test",
        day: "2026-09-16",
        rows: [
          expect.objectContaining({
            invoiceNumber: "INV-1",
            customerName: "Acme Foods",
            balance: 100,
            offset: 0,
          }),
        ],
      }),
    );
  });

  it("does nothing outside the 07:00 hour", async () => {
    const { svc, email } = make();
    await svc.sendDueAlerts(AT_FIVE_LOCAL);
    expect(read).not.toHaveBeenCalled();
    expect(email.sendInvoiceDueDigest).not.toHaveBeenCalled();
  });

  it("is dark by default: preset off reads and sends nothing", async () => {
    const { svc, email, policies } = make({ preset: "off" });
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(policies.resolve).toHaveBeenCalledWith("t1", "invoicing.dueAlertOffsets");
    expect(read).not.toHaveBeenCalled();
    expect(email.sendInvoiceDueDigest).not.toHaveBeenCalled();
  });

  it("an unknown policy value is treated as off", async () => {
    const { svc, email } = make({ preset: "bogus" });
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(email.sendInvoiceDueDigest).not.toHaveBeenCalled();
  });

  it("sends nothing when the day's digest already has a delivery row (day dedupe)", async () => {
    const { svc, email, tdb } = make({ already: true });
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(tdb.emailDelivery.findFirst.mock.calls[0][0].where).toMatchObject({
      tenantId: "t1",
      kind: "INVOICE_DUE_DIGEST",
      entityId: "2026-09-16",
    });
    expect(email.sendInvoiceDueDigest).not.toHaveBeenCalled();
  });

  it("sends nothing when no invoice is on an offset (a paid invoice has balance 0 and is never listed)", async () => {
    const { svc, email } = make({
      rows: [row({ balance: 0 }), row({ dueDate: day("2026-09-17") })],
    });
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(email.sendInvoiceDueDigest).not.toHaveBeenCalled();
  });

  it("skips a user who opted out of the digest", async () => {
    const { svc, email, tdb } = make({
      users: [
        { id: "u1", email: "boss@acme.test" },
        { id: "u2", email: "ops@acme.test" },
      ],
      optOuts: [{ userId: "u2" }],
    });
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(tdb.userPreference.findMany.mock.calls[0][0].where).toMatchObject({
      key: DUE_DIGEST_PREF_KEY,
      value: "false",
    });
    expect(email.sendInvoiceDueDigest.mock.calls.map((c: any[]) => c[0].to)).toEqual([
      "boss@acme.test",
    ]);
  });

  it("an operator denied FINANCE gets no digest; an admin and a finance operator do", async () => {
    const { svc, email } = make({
      users: [
        { id: "u1", email: "boss@acme.test", role: "TENANT_ADMIN", deniedPermissionGroups: [] },
        { id: "u2", email: "ops@acme.test", role: "OPERATOR", deniedPermissionGroups: ["FINANCE"] },
        {
          id: "u3",
          email: "fin@acme.test",
          role: "OPERATOR",
          deniedPermissionGroups: ["BAD_DEBT"],
        },
      ],
    });
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(email.sendInvoiceDueDigest.mock.calls.map((c: any[]) => c[0].to)).toEqual([
      "boss@acme.test",
      "fin@acme.test",
    ]);
  });

  it("W-3531: a person with a ready-made access gets no digest, though no feature group is off", async () => {
    const users = [
      { id: "u1", email: "boss@acme.test", role: "TENANT_ADMIN", deniedCapabilities: [] },
      { id: "u2", email: "x@acme.test", role: "OPERATOR", deniedCapabilities: [INVOICES_ONLY] },
      {
        id: "u3",
        email: "y@acme.test",
        role: "OPERATOR",
        deniedCapabilities: [INVOICES_AND_PAYMENTS],
      },
    ].map((u) => ({ ...u, deniedPermissionGroups: [] }));
    const { svc, email, tdb } = make();
    tdb.user.findMany.mockImplementation(async ({ where: { NOT } }: any) =>
      users.filter(
        (u) =>
          u.role !== NOT?.role ||
          !u.deniedCapabilities.some((v) => NOT.deniedCapabilities.hasSome.includes(v)),
      ),
    );
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(email.sendInvoiceDueDigest.mock.calls.map((c: any[]) => c[0].to)).toEqual([
      "boss@acme.test",
    ]);
  });

  it("one tenant failing never stops the next tenant", async () => {
    const { svc, email, policies } = make({
      tenants: [
        { id: "t1", config: { businessName: "Acme" } },
        { id: "t2", config: { businessName: "Acme Two" } },
      ],
    });
    policies.resolve.mockRejectedValueOnce(new Error("boom"));
    await svc.sendDueAlerts(AT_SEVEN_LOCAL);
    expect(email.sendInvoiceDueDigest).toHaveBeenCalledTimes(1);
    expect(email.sendInvoiceDueDigest.mock.calls[0][0].tenantId).toBe("t2");
  });
});
