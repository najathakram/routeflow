import { API_ERROR_CODES } from "@routeflow/types";
import { CONFLICT_COPY, genericToastCopy } from "./generic-toast-copy";

/**
 * B297 PR5 (#3726): the filing lock's refusals and the locked-period guards show fixed copy by code. Before this,
 * FILING_PERIOD_RUNNING fell through to the neutral 409 sentence and lost the "wait for the period to end" advice.
 */
const NEUTRAL_409 = CONFLICT_COPY;
const err = (code: string, message = "raw server text") => ({
  message: "Request failed with status code 409",
  response: { status: 409, data: { code, message } },
});

describe("genericToastCopy: filing-lock codes", () => {
  it.each([
    [
      API_ERROR_CODES.FILING_PERIOD_RUNNING,
      "This period hasn't ended yet. Lock the filing after the period ends.",
    ],
    [API_ERROR_CODES.FILING_ALREADY_LOCKED, "This filing is already locked."],
    [
      API_ERROR_CODES.FILING_NOT_LOCKABLE,
      "Only a filing that was generated can be locked. Generate it again, then lock it.",
    ],
    [
      API_ERROR_CODES.FILED_PERIOD_LOCKED,
      "This change would move money in a filed, locked period. Record a return or a credit memo instead.",
    ],
    [
      API_ERROR_CODES.LEDGER_PERIOD_LOCKED,
      "This date is in a filed, locked period. Use a date in the current period.",
    ],
  ])("%s has its own sentence, never the neutral 409 or the raw text", (code, copy) => {
    const shown = genericToastCopy(err(code));
    expect(shown).toBe(copy);
    expect(shown).not.toBe(NEUTRAL_409);
    expect(shown).not.toContain("raw server text");
  });

  it("W-3624: a date in a filed month names the month and the next step, in the counter page's words", () => {
    const refused = err("ORDER_DATE_PERIOD_LOCKED");
    Object.assign(refused.response.data, { periodKey: "2026-11", categoryName: "Tobacco" });
    expect(genericToastCopy(refused)).toBe(
      "November 2026 is filed and locked for Tobacco. Pick a date in an open month, or use today.",
    );
  });

  it("W-3624: the server's real locked-month sentence never takes the next step away", () => {
    const said =
      "The 2026-09 filing for this category is locked: the regulated ledger cannot take a row for 2026-09.";
    expect(genericToastCopy(err(API_ERROR_CODES.LEDGER_PERIOD_LOCKED, said))).toBe(
      "This date is in a filed, locked period. Use a date in the current period.",
    );
  });
});
