import {
  STOP_BUSY_COPY,
  STOP_GENERIC_COPY,
  STOP_KEY_CONFLICT_COPY,
  STOP_MOVED_COPY,
  STOP_NOT_ACCEPTED_COPY,
  RUN_CANNOT_FINISH_COPY,
  STOP_REOPENED_COPY,
  STOP_UNDO_HAS_RETURN_COPY,
  STOP_UNDO_REFUSED_COPY,
  stopErrorCopy,
  stopUndoErrorCopy,
  runActionErrorCopy,
  leftToDeliverText,
} from "./driver-stop-copy";
import { readOnlyRefusalCopy } from "./read-only-refusal";
import { releaseStopKey, stopKey } from "./stop-completion-key";

const err = (status?: number, code?: string, message?: string) => ({
  response: status === undefined ? undefined : { status, data: { code, message } },
});

/** A REGULATED_POD_REQUIRED refusal as the API sends it: the structured `reason` picks the line, the message is never read. */
const regErr = (reason: string) => ({
  response: {
    status: 400,
    data: { code: "REGULATED_POD_REQUIRED", reason, message: "raw server text" },
  },
});

/** SA-1098 PR-2 error table: what the driver reads for each answer. */
describe("stopErrorCopy", () => {
  it.each([
    [
      "a 400 fit refusal reads as the fixed line and refreshes, never the server's words",
      err(400, undefined, "Only 7 left."),
      STOP_NOT_ACCEPTED_COPY,
    ],
    [
      "a READ_ONLY 403 reads as the read-only line, not the stop-changed line",
      err(403, "READ_ONLY", "raw"),
      readOnlyRefusalCopy(),
    ],
    [
      "409 IDEMPOTENCY_KEY_CONFLICT reads as the fixed line and refreshes",
      err(409, "IDEMPOTENCY_KEY_CONFLICT", "raw"),
      STOP_KEY_CONFLICT_COPY,
    ],
    ["a lost race (409, no code) refreshes", err(409, undefined, "raw"), STOP_MOVED_COPY],
    ["409 STOP_ALREADY_COMPLETED refreshes", err(409, "STOP_ALREADY_COMPLETED"), STOP_MOVED_COPY],
    [
      "D-31: 409 STOP_REOPENED reads as the reopened line and refreshes",
      err(409, "STOP_REOPENED", "raw server words"),
      STOP_REOPENED_COPY,
    ],
    ["409 MERGE_IN_PROGRESS offers another try", err(409, "MERGE_IN_PROGRESS"), STOP_BUSY_COPY],
    ["503 LOCK_UNAVAILABLE offers another try", err(503, "LOCK_UNAVAILABLE"), STOP_BUSY_COPY],
    [
      "a regulated refusal with no known reason keeps the generic not-accepted line",
      err(400, "REGULATED_POD_REQUIRED", "raw"),
      STOP_NOT_ACCEPTED_COPY,
    ],
    [
      "B149: AGE_CHECK_REQUIRED reads the age-check line",
      regErr("AGE_CHECK_REQUIRED"),
      "This stop needs an age check. Confirm it below, then complete the stop.",
    ],
    [
      "B149: ID_CHECK_REQUIRED reads the ID-check line",
      regErr("ID_CHECK_REQUIRED"),
      "This stop needs an ID check. Check the ID and choose its type below, then complete the stop.",
    ],
    [
      "B149: ID_TYPE_REQUIRED reads the same ID-check line",
      regErr("ID_TYPE_REQUIRED"),
      "This stop needs an ID check. Check the ID and choose its type below, then complete the stop.",
    ],
    [
      "B149: SIGNATURE_REQUIRED reads the signature line",
      regErr("SIGNATURE_REQUIRED"),
      "This stop needs a signature. Get it below, then complete the stop.",
    ],
    [
      "B149: SAFE_DROP_FORBIDDEN reads the hand-over line",
      regErr("SAFE_DROP_FORBIDDEN"),
      "This delivery has to be handed to the customer. It can't be left at the door.",
    ],
    [
      "B149: an unknown reason keeps the generic not-accepted line",
      regErr("SOMETHING_NEW"),
      STOP_NOT_ACCEPTED_COPY,
    ],
    [
      "a 403 (not your run, or not in progress) refreshes",
      err(403, undefined, "raw"),
      STOP_MOVED_COPY,
    ],
    ["no response (offline) offers another try", err(undefined), STOP_GENERIC_COPY],
    ["a 500 offers another try", err(500), STOP_GENERIC_COPY],
  ])("%s", (_l, e, text) => {
    expect(stopErrorCopy(e)).toEqual({ text });
  });
});

describe("stopUndoErrorCopy (SA-1101 A-4)", () => {
  it("409 ORDER_HAS_RETURN reads as the return sentence, not 'This stop changed'", () => {
    const e = err(409, "ORDER_HAS_RETURN", "raw server words");
    expect(stopUndoErrorCopy(e)).toEqual({
      text: "An order on this stop has a return. To undo the stop, cancel the return first.",
    });
    expect(stopUndoErrorCopy(e).text).toBe(STOP_UNDO_HAS_RETURN_COPY);
    expect(stopUndoErrorCopy(e)).not.toEqual(stopErrorCopy(e));
  });

  it("the other answers are unchanged: 400 is the office line, a codeless 409 refreshes", () => {
    expect(stopUndoErrorCopy(err(400, undefined, "payment"))).toEqual({
      text: STOP_UNDO_REFUSED_COPY,
    });
    expect(stopUndoErrorCopy(err(409, undefined, "raw"))).toEqual({ text: STOP_MOVED_COPY });
    expect(stopUndoErrorCopy(err(500))).toEqual({ text: STOP_GENERIC_COPY });
  });
});

describe("runActionErrorCopy", () => {
  it("READ_ONLY reads as the read-only line", () => {
    expect(runActionErrorCopy(err(403, "READ_ONLY", "raw"))).toBe(readOnlyRefusalCopy());
  });
  it("a 400 never shows the server's words", () => {
    expect(runActionErrorCopy(err(400, undefined, "Cannot complete run: 2 stop(s)"))).toBe(
      RUN_CANNOT_FINISH_COPY,
    );
  });
  it("anything else reads as the generic line", () => {
    expect(runActionErrorCopy(err(500))).toBe(STOP_GENERIC_COPY);
    expect(runActionErrorCopy(err(undefined))).toBe(STOP_GENERIC_COPY);
  });
});

describe("leftToDeliverText (review-b F2: every line names its unit)", () => {
  it("a Case line reads in cases and pieces, not raw pieces", () => {
    expect(leftToDeliverText({ orderedQty: 53, unitLabel: "Case", unitsPerBox: 24 }, "ea")).toBe(
      "2 Cases + 5 pcs",
    );
    expect(leftToDeliverText({ orderedQty: 48, unitLabel: "Case", unitsPerBox: 24 })).toBe(
      "2 Cases",
    );
  });
  it("a plain line reads its product unit, or the number alone when it stores none (A-3: no unit is invented)", () => {
    expect(leftToDeliverText({ orderedQty: 12, unitLabel: null, unitsPerBox: null }, "lb")).toBe(
      "12 lb",
    );
    expect(leftToDeliverText({ orderedQty: 12, unitLabel: null, unitsPerBox: null }, null)).toBe(
      "12",
    );
    expect(leftToDeliverText({ orderedQty: 12, unitLabel: null, unitsPerBox: null }, " ")).toBe(
      "12",
    );
  });
  it("a factor-1 unit line counts pieces like a plain line", () => {
    expect(leftToDeliverText({ orderedQty: 6, unitLabel: "Piece", unitsPerBox: 1 }, "ea")).toBe(
      "6 ea",
    );
  });
});

describe("web stop key store", () => {
  beforeEach(() => window.sessionStorage.clear());
  it("keeps one key per stop across reads (and a reload), until released", () => {
    const a = stopKey("s1");
    expect(stopKey("s1")).toBe(a);
    expect(window.sessionStorage.getItem("rf-stop-key:s1")).toBe(a);
    expect(stopKey("s2")).not.toBe(a);
    releaseStopKey("s1");
    expect(window.sessionStorage.getItem("rf-stop-key:s1")).toBeNull();
    expect(stopKey("s1")).not.toBe(a);
  });
});
