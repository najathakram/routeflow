import { InternalServerErrorException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { buildStatementLedger } from "./statement-ledger";

/** W-1475 (row 09): a refused ledger reaches the client as a coded 500, never a bare throw (R-551). Dummy figures. */
describe("buildStatementLedger", () => {
  const period = { fromDay: "2026-03-01", toDay: "2026-03-31" } as const;

  const caught = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    throw new Error("expected a throw");
  };

  it("returns the ledger when the period foots", () => {
    const l = buildStatementLedger({
      ...period,
      closing: 70,
      events: [
        { kind: "invoice", amount: 100, day: "2026-02-10" },
        { kind: "payment", amount: 30, day: "2026-03-05" },
      ],
    });
    expect(l).toMatchObject({ opening: 100, payments: 30, closing: 70 });
  });

  it("a closing that does not foot is a 500 with STATEMENT_LEDGER_MISMATCH and both figures", () => {
    const e = caught(() =>
      buildStatementLedger({
        ...period,
        closing: 70.01,
        events: [
          { kind: "invoice", amount: 100, day: "2026-02-10" },
          { kind: "payment", amount: 30, day: "2026-03-05" },
        ],
      }),
    );
    expect(e).toBeInstanceOf(InternalServerErrorException);
    expect((e as InternalServerErrorException).getResponse()).toMatchObject({
      code: API_ERROR_CODES.STATEMENT_LEDGER_MISMATCH,
      expected: 70.01,
      computed: 70,
    });
  });

  it("a negative opening is a 500 with STATEMENT_LEDGER_NEGATIVE_OPENING", () => {
    const e = caught(() =>
      buildStatementLedger({
        ...period,
        closing: 0,
        events: [{ kind: "payment", amount: 5, day: "2026-02-01" }],
      }),
    );
    expect(e).toBeInstanceOf(InternalServerErrorException);
    expect((e as InternalServerErrorException).getResponse()).toMatchObject({
      code: API_ERROR_CODES.STATEMENT_LEDGER_NEGATIVE_OPENING,
      computed: -5,
    });
  });

  it("any other error (a bad input) passes through unchanged", () => {
    const e = caught(() =>
      buildStatementLedger({
        ...period,
        closing: 0,
        events: [{ kind: "payment", amount: -1, day: "2026-03-02" }],
      }),
    );
    expect(e).toBeInstanceOf(RangeError);
  });
});
