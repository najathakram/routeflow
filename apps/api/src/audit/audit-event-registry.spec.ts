import { API_ERROR_CODES } from "../common/api-error-codes";
import { BRAND } from "../common/brand";
import { AUDIT_ACTIONS } from "./audit-actions.constant";
import * as local from "./audit-event-registry";
import {
  AUDIT_AREA_VALUES,
  AUDIT_ENTITY_TYPE_VALUES,
  AUDIT_EVENT_REGISTRY,
  auditRegistryProblems,
  type AuditEventRule,
} from "./audit-event-registry";

/**
 * W-1504 PR-1 (R3; T4): the audited-action registry. The shared list lives in `packages/types/api/audit-events.ts` (web
 * and mobile read its labels); the API keeps a literal copy because it never value-imports `@routeflow/types` at runtime
 * (`no-runtime-workspace-imports.spec.ts`). This spec pins the copy to the shared list and the registry's own rules.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const shared = require("@routeflow/types") as Record<string, unknown>;

const rows = Object.entries(AUDIT_EVENT_REGISTRY) as Array<[string, AuditEventRule]>;

describe("audit registry: the API copy equals the shared list (L-072)", () => {
  it.each([
    "AUDIT_EVENT_REGISTRY",
    "AUDIT_VIA_VALUES",
    "AUDIT_AREA_VALUES",
    "AUDIT_ENTITY_TYPE_VALUES",
    "AUDIT_SECRET_WORDS",
    "AUDIT_SECRET_EXACT_KEYS",
    "AUDIT_REASON_MAX",
    "AUDIT_HISTORY_PAGE",
    "AUDIT_HISTORY_PAGE_MAX",
    "AUDIT_HISTORY_CHILD_MAX",
    "AUDIT_ACTIVITY_DEFAULT_DAYS",
    "AUDIT_SUPPORT_ACTOR_TEMPLATE",
  ])("%s", (name) => {
    expect(shared[name]).toBeDefined();
    expect((local as Record<string, unknown>)[name]).toEqual(shared[name]);
  });
});

describe("the support actor name comes from the brand constant (SA-C 7324815241)", () => {
  it('is "{product} support", built from BRAND.name, never a typed product name', () => {
    expect(local.AUDIT_SUPPORT_ACTOR_TEMPLATE).toBe("{brand} support");
    expect(local.AUDIT_SUPPORT_ACTOR_NAME).toBe(`${BRAND.name} support`);
    const sharedName = shared.auditSupportActorName as (brandName: string) => string;
    expect(sharedName(BRAND.name)).toBe(local.AUDIT_SUPPORT_ACTOR_NAME);
    expect(sharedName("Acme")).toBe("Acme support");
  });
});

describe("audit registry rules (T4)", () => {
  it("has no problems: (entityType, action) unique, known area and entity type, a label and read access", () => {
    expect(auditRegistryProblems(AUDIT_EVENT_REGISTRY)).toEqual([]);
  });

  it("red probe: a duplicate (entityType, action) pair is a problem", () => {
    const dup = {
      ...AUDIT_EVENT_REGISTRY,
      "invoice.voided-again": AUDIT_EVENT_REGISTRY["invoice.voided"],
    };
    expect(auditRegistryProblems(dup)).toEqual([
      'invoice.voided-again: (invoice, invoice.voided) is also registry row "invoice.voided"',
    ]);
  });

  it("red probe: an unknown area, an unknown entity type, a blank label and no read access are problems", () => {
    const bad = {
      "x.bad": {
        action: "x.bad",
        entityType: "Spaceship",
        area: "MOON",
        readAccess: {},
        reason: "none",
        label: " ",
        status: "live",
      },
    } as unknown as Record<string, AuditEventRule>;
    expect(auditRegistryProblems(bad)).toEqual([
      "x.bad: area MOON is not an AUDIT_AREA value",
      "x.bad: entity type Spaceship is not an AUDIT_ENTITY_TYPE value",
      "x.bad: no label",
      "x.bad: no read access",
    ]);
  });

  it("one string per stored action: the registry meets AUDIT_ACTIONS only at the four rows it adopts", () => {
    const known = new Set<string>(Object.values(AUDIT_ACTIONS));
    const shared = rows
      .map(([, r]) => r.action)
      .filter((a) => known.has(a))
      .sort();
    expect(shared).toEqual(
      [
        AUDIT_ACTIONS.INVOICE_WRITTEN_OFF,
        AUDIT_ACTIONS.STANDARD_REFUND_RECORDED,
        AUDIT_ACTIONS.VENDOR_BILL_PAYMENT_MOVED_TO_CREDIT,
        AUDIT_ACTIONS.VENDOR_BILL_VOID_NO_RECEIPT,
      ].sort(),
    );
  });

  it("no stored action collides with an API error code", () => {
    const codes = new Set<string>(Object.values(API_ERROR_CODES));
    expect(rows.map(([, r]) => r.action).filter((a) => codes.has(a))).toEqual([]);
  });

  it("the stored action equals the registry id, except SA-442's credit-note words", () => {
    const differ = rows.filter(([id, r]) => r.action !== id).map(([id, r]) => `${id}=${r.action}`);
    expect(differ.sort()).toEqual([
      "credit-note.edited=EDITED",
      "credit-note.reissued=REISSUED",
      "credit-note.superseded=SUPERSEDED",
      "credit-note.voided=VOIDED",
    ]);
  });

  it("read access follows the area: money is FINANCE, cost is CATALOG, people and settings are TENANT_ADMIN", () => {
    const expected: Record<string, unknown> = {
      PAYMENTS: { group: "FINANCE" },
      INVOICES: { group: "FINANCE" },
      CREDIT: { group: "FINANCE" },
      REFUNDS: { group: "FINANCE" },
      SUPPLIER_BILLS: { group: "FINANCE" },
      COST: { group: "CATALOG" },
      STOCK: { group: "CATALOG" },
      PRICES: { group: "CATALOG" },
      PEOPLE: { role: "TENANT_ADMIN" },
      SETTINGS: { role: "TENANT_ADMIN" },
    };
    expect(Object.keys(expected).sort()).toEqual([...AUDIT_AREA_VALUES].sort());
    const wrong = rows
      .filter(
        ([, r]) =>
          JSON.stringify(r.readAccess) !==
          // W-3030 (owner): a customer's tier line is for everyone who opens customers
          JSON.stringify(r.entityType === "Customer" ? { group: "CUSTOMERS" } : expected[r.area]),
      )
      .map(([id]) => id);
    expect(wrong).toEqual([]);
  });

  it("pins the row set: 58 live (W-3703's invoice.addresses-changed; W-1503 K3's payment.released; W-1913 PR-B's route-stop.customer-moved; stock.adjusted, W-1504 PR2; 32 new + 8 adopted + #4660's 2 nav rows, PR-5b + H-2's 3 payment rows + W-1487's invoice.terms-changed + W-1504 PR-3b's capped row + IF-3c's import.opening-posted + W-1850's invoice.customer-changed + W-1497 PR-A's 2 dashboard-layout rows) + SA-1552 PR1's refund.requested, refund.decided and refund.paid + PR3a's refund.cancelled and customer-credit.refunded + W-1483 P4b-3's po-charge.posted and po-charge.reversed) and 5 reserved for refund.voided and W-1496", () => {
    const by = (s: string) =>
      rows
        .filter(([, r]) => r.status === s)
        .map(([id]) => id)
        .sort();
    // 95 with W-3910's order.customer-moved; 94 with W-3626's credit-note.reopened; 93 with W-3629's supplier-bill.payment-edited and payment-removed; 91 with W-3625's invoice.reinstated; 90 with W-3703's invoice.addresses-changed; 89 with W-3628's supplier-bill.details-edited; 88 with W-3658's credit-note.emailed; 87 with W-3530's invoice.note-changed; 86 with W-3361's refund.moved; 85 with W-3428's stock.counted; 84 with W-3037's sales-agent.customer-moved and sales-agent.rate-changed; 82 with W-3030's customer.price-tier-changed; 81 with W-2963 PR 2's five price rows; 76 with W-2963's payment.recorded, -part, -by-support-part and invoice.marked-sent; 72 with W-1491 P2's six payment-review rows; 66 with W-1649's customer-credit.bounced (65 with W-2214's supplier-bill.invoice-number-edited).
    expect(by("live")).toHaveLength(95);
    expect(by("live")).toContain("credit-note.reopened");
    expect(by("live")).toContain("customer.price-tier-changed");
    expect(by("live")).toContain("invoice.terms-changed");
    expect(by("live")).toContain("invoice.customer-changed");
    expect(by("live")).toContain("credit-note.capped");
    expect(by("live")).toContain("stock.adjusted");
    expect(by("live")).toContain("stock.counted");
    expect(by("live")).toContain("stock-count.reset.started");
    expect(by("live")).toContain("stock-count.reset.committed");
    expect(by("reserved")).toEqual([
      "refund.voided",
      "staff-role.created",
      "staff-role.deleted",
      "staff-role.updated",
      "user.capabilities-changed",
    ]);
    expect(rows).toHaveLength(100);
  });

  it("the write-off keeps its required reason; void and unvoid stay optional until owner Q-B", () => {
    expect(AUDIT_EVENT_REGISTRY["invoice.written_off"].reason).toBe("required");
    expect(AUDIT_EVENT_REGISTRY["invoice.reinstated"].reason).toBe("required");
    expect(AUDIT_EVENT_REGISTRY["invoice.voided"].reason).toBe("optional");
    expect(AUDIT_EVENT_REGISTRY["invoice.unvoided"].reason).toBe("optional");
    expect(AUDIT_EVENT_REGISTRY["credit-note.voided"].reason).toBe("optional");
    expect(AUDIT_EVENT_REGISTRY["supplier-bill.voided"].reason).toBe("optional");
  });

  it("every entity type a row names is an AUDIT_ENTITY_TYPE value, and every value is used", () => {
    const used = new Set(rows.map(([, r]) => r.entityType));
    expect([...AUDIT_ENTITY_TYPE_VALUES].filter((t) => !used.has(t))).toEqual([]);
  });
});
