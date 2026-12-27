/**
 * L-072 pattern: the API cannot value-import @routeflow/types, so it keeps its own literals and sentences; web and
 * mobile read the shared ones. They must stay equal, word for word.
 */
import { CORRECTION_BASES, LINE_EDIT_MODES, LOCKED_REASONS } from "./delivered-line-edit-mode";
import * as copy from "./delivered-line-copy";
import {
  CORRECT_IDENTITY_MESSAGE,
  LOCKED_COPY,
  OPERATOR_NOTE,
  RETURN_REMAINDER_STOP_COPY,
  STATUS_COPY,
  lockedCopy,
  statusCopy,
} from "./delivered-line-copy";

type Shared = {
  LINE_EDIT_MODE_VALUES?: readonly string[];
  LOCKED_REASON_VALUES?: readonly string[];
  CORRECTION_BASIS_VALUES?: readonly string[];
  LINE_LOCKED_COPY?: Record<string, string>;
  LINE_STATUS_COPY?: Record<string, string>;
  OPERATOR_CORRECT_NOTE?: string;
  fillLockedCopy?: (r: string, w?: object) => string;
};

function shared(): Shared {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("@routeflow/types") as Shared;
}

const sorted = (xs: Iterable<string>) => [...xs].sort();

describe("line edit mode parity (@routeflow/types vs api)", () => {
  it("the modes are set-equal", () => {
    expect(sorted(shared().LINE_EDIT_MODE_VALUES ?? [])).toEqual(sorted(LINE_EDIT_MODES));
  });

  it("LINE_EDIT_MODES equals the wire's values (IF-1S: 4, with BILL_ONLY on both sides)", () => {
    const wire = sorted(shared().LINE_EDIT_MODE_VALUES ?? []);
    expect(wire).toEqual(sorted(LINE_EDIT_MODES));
    expect(wire).toEqual(["BILL_ONLY", "CORRECT", "EDIT", "LOCKED"]);
  });

  it("the locked reasons are set-equal", () => {
    expect(sorted(shared().LOCKED_REASON_VALUES ?? [])).toEqual(sorted(LOCKED_REASONS));
  });

  it("the correction bases are set-equal", () => {
    expect(sorted(shared().CORRECTION_BASIS_VALUES ?? [])).toEqual(sorted(CORRECTION_BASES));
  });

  it("the status sentences are word-for-word equal", () => {
    expect(shared().LINE_STATUS_COPY).toEqual({ ...STATUS_COPY });
    expect(shared().fillLockedCopy?.("STATUS", { status: "REFUSED" })).toBe(statusCopy("REFUSED"));
  });

  it("the sentence table is word-for-word equal, one row per reason but ROLE", () => {
    expect(shared().LINE_LOCKED_COPY).toEqual({ ...LOCKED_COPY });
    expect(Object.keys(LOCKED_COPY).sort()).toEqual(
      sorted(LOCKED_REASONS.filter((r) => r !== "ROLE" && r !== "STATUS")),
    );
  });

  it("the stop-linked RETURN_REMAINDER sentence is equal and carries the billed figure", () => {
    expect((shared() as { RETURN_REMAINDER_STOP_COPY?: string }).RETURN_REMAINDER_STOP_COPY).toBe(
      RETURN_REMAINDER_STOP_COPY,
    );
    const words = { item: "Acme Widget", stopLinked: true, billed: 8, unit: "cases" };
    const text = lockedCopy("RETURN_REMAINDER", words);
    expect(text).toBe(shared().fillLockedCopy?.("RETURN_REMAINDER", words));
    expect(text).toContain("(8 cases)");
    expect(lockedCopy("RETURN_REMAINDER", { item: "Acme Widget" })).toBe(
      LOCKED_COPY.RETURN_REMAINDER.replace("{item}", "Acme Widget"),
    );
  });

  it("the operator note and the fill rule agree", () => {
    expect(shared().OPERATOR_CORRECT_NOTE).toBe(OPERATOR_NOTE);
    for (const reason of Object.keys(LOCKED_COPY) as Array<keyof typeof LOCKED_COPY>) {
      const words = { item: "Acme Widget", invoiceNumber: "INV-1" };
      expect(shared().fillLockedCopy?.(reason, words)).toBe(lockedCopy(reason, words));
    }
    expect(shared().fillLockedCopy?.("UNIT", {})).toBe(lockedCopy("UNIT", {}));
  });

  it("no sentence sends anyone to set the order back, or promises a later update (W-3175)", () => {
    for (const s of Object.values(copy).flatMap((v) =>
      typeof v === "string" ? [v] : typeof v === "object" ? Object.values(v) : [],
    ))
      expect(s).not.toMatch(/reopen the order|mark the order delivered again|in the next update/i);
  });

  it("no sentence tells an admin a delivered line can never be changed (W-1441)", () => {
    for (const s of [
      ...Object.values(LOCKED_COPY),
      ...Object.values(STATUS_COPY),
      OPERATOR_NOTE,
      CORRECT_IDENTITY_MESSAGE,
    ])
      expect(s).not.toMatch(/can never|never be changed|can't ever|cannot ever|no way to change/i);
  });
});
