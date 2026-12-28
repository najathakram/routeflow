import { deliveredLineEditMode, type DeliveredLineFacts } from "./delivered-line-edit-mode";
import { inCorrectionLockClass } from "./delivered-line-correction";
import type { DeliveredModes } from "./delivered-line-facts";

/**
 * IF-1S PR 2 (R-681): the correction lock class follows the decider. With the switch off it is master's class, for every
 * combination of facts and line shape; the reference below is a COPY of the class as it stood at 770a8a2465
 * (`delivered-line-correction.ts`, `inLockClass`), kept as code. It is frozen: a later ruling that changes the order-led
 * class on purpose edits this copy in the same diff and says so.
 */
const masterClass = (
  role: string | undefined,
  hasTenant: boolean,
  status: string,
  preHolds: boolean,
  /** W-3175 changed this copy on purpose: on a DELIVERED order, a line the decider lets an admin correct joins the class. */
  free: boolean,
) =>
  role === "TENANT_ADMIN" &&
  hasTenant &&
  (["CONFIRMED", "PARTIALLY_DELIVERED"].includes(status) || (status === "DELIVERED" && free)) &&
  preHolds;

const B = [false, true];

function facts(over: Partial<DeliveredLineFacts>): DeliveredLineFacts {
  return {
    role: "TENANT_ADMIN",
    hasTenant: true,
    orderStatus: "DELIVERED",
    onRun: false,
    stopCompleted: false,
    routeRunLinked: false,
    orderRouteRows: false,
    routeLineIds: new Set(),
    officeLineIds: new Set(["L1"]),
    liveReturn: false,
    partlyInvoiced: false,
    writtenOffInvoiceNumber: null,
    shipmentBilled: false,
    invoiceLed: false,
    mayCorrectIssued: true,
    restockAdminOnly: false,
    offSizeLineIds: new Set(),
    ...over,
  };
}

/** The pre-transaction decisions `assertPre` hands the class: none at all when the order holds no live delivered line. */
function preModes(
  line: { id: string; status: string; deliveredQty: number; unitLabel: string | null },
  f: DeliveredLineFacts,
) {
  const modes: DeliveredModes = new Map();
  if (line.deliveredQty > 0) modes.set(line.id, deliveredLineEditMode(line, f));
  return modes;
}

describe("IF-1S PR 2: the correction lock class follows the decider", () => {
  it("switch off: every combination of facts and line shape gives master's class", () => {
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
            for (const routeRunLinked of B)
              for (const liveReturn of B)
                for (const partlyInvoiced of B)
                  for (const shipmentBilled of B)
                    for (const unitLabel of [null, "case"])
                      for (const deliveredQty of [0, 10])
                        for (const [mayCorrectIssued, restockAdminOnly] of [
                          [false, false],
                          [true, false],
                          [true, true],
                        ]) {
                          const line = { id: "L1", status: "PENDING", deliveredQty, unitLabel };
                          const f = facts({
                            role,
                            hasTenant,
                            orderStatus,
                            onRun,
                            routeRunLinked,
                            liveReturn,
                            partlyInvoiced,
                            shipmentBilled,
                            mayCorrectIssued,
                            restockAdminOnly,
                          });
                          const preHolds = deliveredQty > 0;
                          cases++;
                          const got = inCorrectionLockClass(
                            { role, hasTenant, status: orderStatus, preHolds },
                            preModes(line, f),
                          );
                          const want = masterClass(
                            role,
                            hasTenant,
                            orderStatus,
                            preHolds,
                            !unitLabel &&
                              ![
                                onRun,
                                routeRunLinked,
                                liveReturn,
                                partlyInvoiced,
                                shipmentBilled,
                              ].some(Boolean),
                          );
                          if (got !== want && misses.length < 10)
                            misses.push(
                              `${JSON.stringify({ role, hasTenant, orderStatus, line })}: ${got}`,
                            );
                        }
    expect(cases).toBe(19_200); // 5 roles x 2 x 5 statuses x 2^5 x 2 units x 2 delivered x 3 corrector pairs
    expect(misses).toEqual([]);
  });

  it("before assertPre (no decisions yet) the class is master's: the budget never shrinks", () => {
    expect(
      inCorrectionLockClass({
        role: "TENANT_ADMIN",
        hasTenant: true,
        status: "CONFIRMED",
        preHolds: true,
      }),
    ).toBe(true);
    expect(
      inCorrectionLockClass({
        role: "TENANT_ADMIN",
        hasTenant: true,
        status: "DELIVERED",
        preHolds: true,
      }),
    ).toBe(false);
  });

  const line = { id: "L1", status: "DELIVERED", deliveredQty: 10, unitLabel: null };
  const on = (over: Partial<DeliveredLineFacts>) => facts({ invoiceLed: true, ...over });
  const classOf = (f: DeliveredLineFacts) =>
    inCorrectionLockClass(
      { role: f.role, hasTenant: f.hasTenant, status: f.orderStatus, preHolds: true },
      preModes(line, f),
    );

  it("R-681: an admin on an invoice-led DELIVERED order is in the class (master: out, so the edit was 409 ORDER_CHANGED_DURING_EDIT)", () => {
    expect(classOf(on({}))).toBe(true);
  });

  it("R-681: the non-admin corrector that mayRestock allows is in the class (master: out)", () => {
    expect(classOf(on({ role: "OPERATOR", mayCorrectIssued: true, restockAdminOnly: false }))).toBe(
      true,
    );
  });

  it("a BILL_ONLY caller never restocks, so it takes no returns lock: out of the class", () => {
    expect(classOf(on({ role: "OPERATOR", mayCorrectIssued: true, restockAdminOnly: true }))).toBe(
      false,
    );
  });

  it("a locked invoice-led line (a live return) keeps the order out of the class", () => {
    expect(classOf(on({ liveReturn: true }))).toBe(false);
  });
});
