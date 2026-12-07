/** W-1473 PR-A: the one "this note backs a return" rule, and that all its readers use it (no re-typed copy). */
import { readFileSync } from "fs";
import { join } from "path";
import { DEAD_RETURN_STATUSES } from "../returns/return-statuses";
import {
  LIVE_RETURN_STATUS_WHERE,
  RETURN_BACKS_ANY_NOTE_WHERE,
  returnBackingNoteWhere,
  returnBackingNotesWhere,
} from "./return-backed-note";

describe("return-backed note rule", () => {
  it("a live return is any status but CANCELLED or REJECTED, never refundMethod", () => {
    expect(LIVE_RETURN_STATUS_WHERE).toEqual({ notIn: DEAD_RETURN_STATUSES });
    expect(returnBackingNoteWhere("cn-1")).toEqual({
      creditNoteId: "cn-1",
      status: { notIn: DEAD_RETURN_STATUSES },
    });
    expect(RETURN_BACKS_ANY_NOTE_WHERE).toEqual({
      creditNoteId: { not: null },
      status: { notIn: DEAD_RETURN_STATUSES },
    });
    expect(
      JSON.stringify([returnBackingNoteWhere("x"), RETURN_BACKS_ANY_NOTE_WHERE]),
    ).not.toContain("refundMethod");
  });

  it("the dead list comes from DEAD_RETURN_STATUSES, and a list read exists", () => {
    expect(LIVE_RETURN_STATUS_WHERE.notIn).toBe(DEAD_RETURN_STATUSES);
    expect(returnBackingNotesWhere(["a", "b"])).toEqual({
      creditNoteId: { in: ["a", "b"] },
      status: { notIn: DEAD_RETURN_STATUSES },
    });
  });

  it.each([
    "credit-notes/credit-notes.service.ts",
    "credit-notes/credit-note-reissue.service.ts",
    "customers/available-credit.ts",
    "invoices/invoice-void-tx.ts",
    "credit-notes/return-backed-note.ts",
  ])("%s does not re-type the dead-return list", (file) => {
    const src = readFileSync(join(__dirname, "..", file), "utf8");
    // any literal CANCELLED/REJECTED pair in either order, inside or outside a notIn/in
    expect(src).not.toMatch(/["']CANCELLED["']\s*,\s*["']REJECTED["']/);
    expect(src).not.toMatch(/["']REJECTED["']\s*,\s*["']CANCELLED["']/);
    expect(src).toMatch(/return-backed-note|return-statuses/);
  });
});
