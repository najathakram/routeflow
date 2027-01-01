import { auditIssuedInvoiceEdit } from "./invoice-audit";
import { AUDIT_REASON_MAX } from "../audit/audit-event-registry";
import { LEGACY_AUDIT_ADAPTERS } from "../audit/audit-legacy-adapters";

/** W-1721 (IF-2r): the plain issued edit stores the optional reason on its `invoice.revised` row, as the sale edit does. */
const view = (total: number) => ({
  total,
  lines: [] as any[],
  discount: 0,
  shippingFee: 0,
  taxAmount: 0,
  notes: null,
});
const run = async (reason?: string | null) => {
  const create = jest.fn().mockResolvedValue({});
  const invoice = { findFirst: jest.fn().mockResolvedValue(null) };
  await auditIssuedInvoiceEdit({ auditLog: { create }, invoice } as any, {
    invoiceId: "inv-1",
    actor: "u1",
    fromStatus: "SENT",
    toStatus: "SENT",
    before: view(100) as any,
    after: view(90) as any,
    figureFree: false,
    consented: false,
    ...(reason !== undefined && { reason }),
  });
  return create.mock.calls[0][0].data.meta as Record<string, unknown>;
};

describe("auditIssuedInvoiceEdit reason", () => {
  it("stores a trimmed reason on the row", async () => {
    expect((await run("  customer returned two boxes ")).reason).toBe(
      "customer returned two boxes",
    );
  });
  it.each([undefined, null, "", "   "])(
    "no reason (%p): the row carries reason null",
    async (r) => {
      expect((await run(r)).reason).toBeNull();
    },
  );
  it("cuts a reason at AUDIT_REASON_MAX", async () => {
    const r = (await run("x".repeat(AUDIT_REASON_MAX + 50))).reason as string;
    expect(r).toHaveLength(AUDIT_REASON_MAX);
  });
});

describe("invoice.revised legacy adapter", () => {
  const map = LEGACY_AUDIT_ADAPTERS["invoice.revised"].map;
  it("maps the stored reason (both writers use meta.reason)", () => {
    expect(map({ reason: " fixed price " } as any).reason).toBe("fixed price");
  });
  it("no reason stays absent", () => {
    expect(map({} as any).reason ?? null).toBeNull();
  });
});
