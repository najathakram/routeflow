/**
 * W-1473 (trail pick, plan-w1504): "Frozen: check returned" is derived from DATA, never by parsing the advance's note.
 * `isFrozenByBouncedCheck` is true only when ALL hold:
 *   - the reference ends with :REVERSED;
 *   - the reference does not start with "RUN:" (a run reversal is not a bounce);
 *   - the advance's source group has a row with checkStatus BOUNCED. The group is the paymentGroupId of the
 *     sourcePaymentId's row, or that row alone when it has no group (the same group read as C3's A3).
 */
import * as fs from "fs";
import * as path from "path";
import { isBounceableKeptWholeCheck, isFrozenByBouncedCheck } from "./advance-balance-write";

type Pay = { id: string; paymentGroupId: string | null; checkStatus: string | null };

function db(rows: Pay[]) {
  return {
    invoicePayment: {
      findFirst: jest.fn(async (args: any) => rows.find((r) => r.id === args.where.id) ?? null),
      findMany: jest.fn(async (args: any) =>
        rows.filter((r) => r.paymentGroupId === args.where.paymentGroupId),
      ),
    },
  };
}

const grouped: Pay[] = [
  { id: "src", paymentGroupId: "g1", checkStatus: null },
  { id: "sib", paymentGroupId: "g1", checkStatus: "BOUNCED" },
  { id: "other", paymentGroupId: "g2", checkStatus: "BOUNCED" },
];

describe("isFrozenByBouncedCheck", () => {
  it("reversed, not a run, and a BOUNCED row in the source's group: frozen", async () => {
    const d = db(grouped);
    expect(
      await isFrozenByBouncedCheck(d, { reference: "CHK 1001:REVERSED", sourcePaymentId: "src" }),
    ).toBe(true);
    expect(d.invoicePayment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { paymentGroupId: "g1" } }),
    );
  });

  it("an ungrouped source is its own group: BOUNCED on that row alone", async () => {
    const lone = db([{ id: "src", paymentGroupId: null, checkStatus: "BOUNCED" }]);
    expect(
      await isFrozenByBouncedCheck(lone, { reference: ":REVERSED", sourcePaymentId: "src" }),
    ).toBe(true);
    const clear = db([{ id: "src", paymentGroupId: null, checkStatus: "CLEARED" }]);
    expect(
      await isFrozenByBouncedCheck(clear, { reference: ":REVERSED", sourcePaymentId: "src" }),
    ).toBe(false);
  });

  it("not reversed: never frozen, and nothing is read", async () => {
    const d = db(grouped);
    for (const reference of [null, "", "CHK 1001", "REVERSED"]) {
      expect(await isFrozenByBouncedCheck(d, { reference, sourcePaymentId: "src" })).toBe(false);
    }
    expect(d.invoicePayment.findFirst).not.toHaveBeenCalled();
  });

  it("a run reversal (RUN:...:REVERSED) is not a bounce, even beside a bounced check", async () => {
    const d = db(grouped);
    expect(
      await isFrozenByBouncedCheck(d, {
        reference: "RUN:r1:STOP:s1:REVERSED",
        sourcePaymentId: "src",
      }),
    ).toBe(false);
    expect(d.invoicePayment.findFirst).not.toHaveBeenCalled();
  });

  it("no source, a missing source row, or a group with no BOUNCED row: not frozen", async () => {
    expect(await isFrozenByBouncedCheck(db(grouped), { reference: "X:REVERSED" })).toBe(false);
    expect(
      await isFrozenByBouncedCheck(db(grouped), {
        reference: "X:REVERSED",
        sourcePaymentId: "gone",
      }),
    ).toBe(false);
    const quiet = db([
      { id: "src", paymentGroupId: "g1", checkStatus: "DEPOSITED" },
      { id: "sib", paymentGroupId: "g1", checkStatus: null },
    ]);
    expect(
      await isFrozenByBouncedCheck(quiet, { reference: "X:REVERSED", sourcePaymentId: "src" }),
    ).toBe(false);
  });

  it("reads isReversedAdvance: the file keeps ONE endsWith(REVERSED_SUFFIX) test", () => {
    const src = fs.readFileSync(path.join(__dirname, "advance-balance-write.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function isFrozenByBouncedCheck"));
    expect(body).toMatch(/\bisReversedAdvance\(advance\)/);
    expect(src.match(/endsWith\(\s*REVERSED_SUFFIX/g) ?? []).toHaveLength(1);
  });

  // W-1649: a sourceless CHECK advance (kept whole as credit) that is reversed was bounced; nothing else reverses one.
  it("a reversed sourceless CHECK advance is frozen by a bounced check; RUN:, CASH, imported and unreversed are not", async () => {
    const d = db(grouped);
    const base = { method: "CHECK", sourcePaymentId: null, legacyDocumentId: null, balance: 0 };
    expect(await isFrozenByBouncedCheck(d, { ...base, reference: "1234:REVERSED" })).toBe(true);
    // a staff-typed ":REVERSED" on a live advance (balance left) is not the writer's reversal
    expect(
      await isFrozenByBouncedCheck(d, { ...base, balance: 50, reference: "1234:REVERSED" }),
    ).toBe(false);
    expect(await isFrozenByBouncedCheck(d, { ...base, reference: ":REVERSED" })).toBe(true);
    expect(await isFrozenByBouncedCheck(d, { ...base, reference: "1234" })).toBe(false);
    expect(await isFrozenByBouncedCheck(d, { ...base, reference: "RUN:r1:STOP:s1:REVERSED" })).toBe(
      false,
    );
    expect(
      await isFrozenByBouncedCheck(d, { ...base, method: "CASH", reference: "1234:REVERSED" }),
    ).toBe(false);
    expect(
      await isFrozenByBouncedCheck(d, {
        ...base,
        legacyDocumentId: "open-1",
        reference: "1234:REVERSED",
      }),
    ).toBe(false);
    expect(d.invoicePayment.findFirst).not.toHaveBeenCalled();
  });

  it("isBounceableKeptWholeCheck: CHECK, no source, not RUN:, not imported", () => {
    const ok = { method: "CHECK", sourcePaymentId: null, legacyDocumentId: null, reference: "1" };
    expect(isBounceableKeptWholeCheck(ok)).toBe(true);
    expect(isBounceableKeptWholeCheck({ ...ok, reference: null })).toBe(true);
    expect(isBounceableKeptWholeCheck({ ...ok, sourcePaymentId: "p" })).toBe(false);
    expect(isBounceableKeptWholeCheck({ ...ok, method: "ACH" })).toBe(false);
    expect(isBounceableKeptWholeCheck({ ...ok, reference: "RUN:r:STOP:s" })).toBe(false);
    expect(isBounceableKeptWholeCheck({ ...ok, legacyDocumentId: "x" })).toBe(false);
  });

  it("never reads the note", async () => {
    const d = db(grouped);
    expect(
      await isFrozenByBouncedCheck(d, {
        reference: "CHK 1001",
        sourcePaymentId: "src",
        notes: "REVERSED 2026-12-02T00:00:00.000Z: check bounced (payment src)",
      } as any),
    ).toBe(false);
  });
});
