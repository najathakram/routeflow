import { deliveredLineEditMode, type DeliveredLineFacts } from "./delivered-line-edit-mode";
import { isLiveDeliveredLine } from "./delivered-line-lock";

/**
 * IF-1S PR 1: with the switch off (`invoiceLed: false`) the decider answers exactly what it answered before IF-1S, for
 * every combination of facts and line shape. The reference below is a COPY of `deliveredLineEditMode` as it stood at
 * 9cbfd9b9ab, kept as code (never a snapshot). It is frozen: when a later ruling changes order-led behaviour on
 * purpose, that ruling edits this copy in the same diff and says so.
 * W-3624: a DELIVERED order whose stop is COMPLETED answers ROUTE, and one with a live return RETURN (both refuse its
 * Reopen), no longer REOPEN_FIRST.
 */
type Ref =
  | { mode: "EDIT" }
  | { mode: "CORRECT"; basis: string }
  | {
      mode: "LOCKED";
      reason: string;
      operatorNote?: boolean;
      invoiceNumber?: string | null;
      status?: string;
    };

function referenceMode(
  line: { id: string; status?: unknown; deliveredQty?: unknown; unitLabel?: unknown },
  facts: DeliveredLineFacts,
): Ref {
  const locked = (reason: string, more: object = {}): Ref => ({ mode: "LOCKED", reason, ...more });
  if (!isLiveDeliveredLine(line)) return { mode: "EDIT" };
  if (typeof line.unitLabel === "string" && line.unitLabel.trim() !== "") return locked("UNIT");
  if (!(facts.role === "TENANT_ADMIN" && facts.hasTenant)) {
    const asAdmin = referenceMode(line, { ...facts, role: "TENANT_ADMIN", hasTenant: true });
    return locked("ROLE", {
      operatorNote: facts.role === "OPERATOR" && asAdmin.mode === "CORRECT",
    });
  }
  if (facts.orderStatus === "DELIVERED")
    return locked(facts.stopCompleted ? "ROUTE" : facts.liveReturn ? "RETURN" : "REOPEN_FIRST");
  if (!["CONFIRMED", "PARTIALLY_DELIVERED"].includes(facts.orderStatus))
    return locked("STATUS", { status: facts.orderStatus });
  if (facts.onRun) return locked("ON_RUN");
  const office = facts.officeLineIds.has(line.id);
  const route = facts.routeLineIds.has(line.id);
  if (route || facts.stopCompleted || facts.routeRunLinked || facts.orderRouteRows)
    return locked("ROUTE");
  if (facts.liveReturn) return locked("RETURN");
  if (facts.partlyInvoiced) return locked("SPLIT_BILL");
  if (facts.writtenOffInvoiceNumber != null)
    return locked("WRITTEN_OFF", { invoiceNumber: facts.writtenOffInvoiceNumber });
  if (facts.shipmentBilled) return locked("SHIPMENT_BILLED");
  return { mode: "CORRECT", basis: office ? "OFFICE" : "NONE" };
}

const B = [false, true];

describe("IF-1S PR 1: order-led parity (switch off)", () => {
  it("invoiceLed false: every combination of facts and line shape equals the frozen reference copy", () => {
    const misses: string[] = [];
    let cases = 0;
    for (const role of ["TENANT_ADMIN", "OPERATOR", "DRIVER", "SUPER_ADMIN", undefined])
      for (const hasTenant of B)
        for (const orderStatus of [
          "CONFIRMED",
          "PARTIALLY_DELIVERED",
          "DELIVERED",
          "PENDING",
          "REFUSED",
        ])
          for (const onRun of B)
            for (const stopCompleted of B)
              for (const routeRunLinked of B)
                for (const orderRouteRows of B)
                  for (const rows of ["none", "route", "office", "both"])
                    for (const liveReturn of B)
                      for (const partlyInvoiced of B)
                        for (const writtenOffInvoiceNumber of [null, "INV-7"])
                          for (const shipmentBilled of B)
                            for (const unitLabel of [null, "case"])
                              for (const deliveredQty of [0, 10])
                                for (const [mayCorrectIssued, restockAdminOnly] of [
                                  [false, false],
                                  [true, false],
                                  [true, true],
                                ]) {
                                  const line = {
                                    id: "L1",
                                    status: "PENDING",
                                    deliveredQty,
                                    unitLabel,
                                  };
                                  const facts: DeliveredLineFacts = {
                                    role,
                                    hasTenant,
                                    orderStatus,
                                    onRun,
                                    stopCompleted,
                                    routeRunLinked,
                                    orderRouteRows,
                                    routeLineIds: new Set(
                                      rows === "route" || rows === "both" ? ["L1"] : [],
                                    ),
                                    officeLineIds: new Set(
                                      rows === "office" || rows === "both" ? ["L1"] : [],
                                    ),
                                    liveReturn,
                                    partlyInvoiced,
                                    writtenOffInvoiceNumber,
                                    shipmentBilled,
                                    invoiceLed: false,
                                    mayCorrectIssued,
                                    restockAdminOnly,
                                  };
                                  cases++;
                                  const got = JSON.stringify(deliveredLineEditMode(line, facts));
                                  const want = JSON.stringify(referenceMode(line, facts));
                                  if (got !== want && misses.length < 10)
                                    misses.push(
                                      `${JSON.stringify({ ...facts, routeLineIds: rows, officeLineIds: undefined, line })}: ${got} != ${want}`,
                                    );
                                }
    expect(cases).toBe(614_400); // 5 roles x 2 x 5 statuses x 2^4 x 4 row shapes x 2^6 x 3 corrector pairs
    expect(misses).toEqual([]);
  });
});
