/**
 * B1664 structural pin (L-205): the void refuses a live return's credit cut in ONE place, inside voidInvoiceAndAuditInTx,
 * AFTER the wallet release and BEFORE the core. After, because a memo spent on this same invoice gets its money back from the
 * release and only then reads unused; before, so a refusal comes ahead of the core's first write. Both void callers (the
 * invoice void and the order cancel) pass through this function, so no caller wires its own copy.
 */
import { readFileSync } from "fs";
import path from "path";

const SRC = readFileSync(path.join(__dirname, "invoice-void-tx.ts"), "utf8");

/** The body of `voidInvoiceAndAuditInTx`, from its declaration to the end of the file's next top-level function. */
function auditedVoidBody(): string {
  const start = SRC.indexOf("export async function voidInvoiceAndAuditInTx(");
  expect(start).toBeGreaterThan(-1);
  const next = SRC.indexOf("\nasync function voidInvoiceCoreInTx(", start);
  expect(next).toBeGreaterThan(start);
  return SRC.slice(start, next);
}

describe("B1664: voidInvoiceAndAuditInTx checks the live-return credit cut between the release and the core", () => {
  it("calls assertNoLiveReturnCreditCut after releaseWalletApplicationsInTx and before voidInvoiceCoreInTx", () => {
    const body = auditedVoidBody();
    const release = body.indexOf("releaseWalletApplicationsInTx(");
    const guard = body.indexOf("assertNoLiveReturnCreditCut(");
    const core = body.indexOf("voidInvoiceCoreInTx(");
    expect(release).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(release);
    expect(core).toBeGreaterThan(guard);
  });

  it("the guard reads the notes once and the core cuts those same rows, by the same cut helper (never a second read or literal)", () => {
    expect(SRC).toContain("export function sourcedLiveNotesWhere(");
    expect(SRC).toContain("export function noteVoidOutcome(");
    expect(SRC.match(/sourcedLiveNotesWhere\(/g)!.length).toBe(2); // declaration, the guard's one read
    expect(SRC.match(/noteVoidOutcome\(/g)!.length).toBeGreaterThanOrEqual(3); // declaration, guard, core
    expect(auditedVoidBody()).toMatch(
      /const sourcedNotes = await assertNoLiveReturnCreditCut\(tx, id\);[\s\S]*voidInvoiceCoreInTx\(\s*deps,\s*tx,\s*id,\s*orderId,\s*sourcedNotes[,\s\w.]*\)/,
    );
    const coreAt = SRC.indexOf("async function voidInvoiceCoreInTx(");
    expect(coreAt).toBeGreaterThan(-1);
    expect(SRC.slice(coreAt)).not.toContain("creditNote.findMany");
  });

  it("the live-return rule is the shared helper, not a second literal", () => {
    expect(SRC).toContain("returnBackingNotesWhere(");
    expect(SRC).toContain('from "../credit-notes/return-backed-note"');
    expect(SRC).not.toMatch(/["']CANCELLED["']|["']REJECTED["']|DEAD_RETURN_STATUSES/);
  });
});
