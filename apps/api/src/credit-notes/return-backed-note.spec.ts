/** W-1473 PR-A: the one "this note backs a return" rule, and that all its readers use it (no re-typed copy). */
import { readFileSync } from "fs";
import { join } from "path";
import {
  LIVE_RETURN_STATUS_WHERE,
  RETURN_BACKS_ANY_NOTE_WHERE,
  returnBackingNoteWhere,
} from "./return-backed-note";

describe("return-backed note rule", () => {
  it("a live return is any status but CANCELLED or REJECTED, never refundMethod", () => {
    expect(LIVE_RETURN_STATUS_WHERE).toEqual({ notIn: ["CANCELLED", "REJECTED"] });
    expect(returnBackingNoteWhere("cn-1")).toEqual({
      creditNoteId: "cn-1",
      status: { notIn: ["CANCELLED", "REJECTED"] },
    });
    expect(RETURN_BACKS_ANY_NOTE_WHERE).toEqual({
      creditNoteId: { not: null },
      status: { notIn: ["CANCELLED", "REJECTED"] },
    });
    expect(
      JSON.stringify([returnBackingNoteWhere("x"), RETURN_BACKS_ANY_NOTE_WHERE]),
    ).not.toContain("refundMethod");
  });

  it.each([
    "credit-notes/credit-notes.service.ts",
    "credit-notes/credit-note-reissue.service.ts",
    "customers/available-credit.ts",
  ])("%s does not re-type the status list", (file) => {
    const src = readFileSync(join(__dirname, "..", file), "utf8");
    expect(src).not.toMatch(/notIn:\s*\[\s*"CANCELLED"/);
    expect(src).toMatch(/return-backed-note/);
  });
});
