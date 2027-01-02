/** W-3715: a credit memo's 409 names the memo the first try saved, so the form can link to it. */
import { creditNoteReplay } from "./credit-note-replay";

it("the same key with other figures: 409 with the saved memo's id", async () => {
  const idempotency = {
    hashFor: () => "h",
    acquireLock: async () => undefined,
    check: async () => ({ fingerprint: "other", creditNoteId: "cn-1" }),
  } as any;
  const replay = creditNoteReplay(idempotency, "t1", "k1", "creditNoteCreate", {}, "used");
  await expect(replay.before({ tenantTransaction: (fn) => fn({}) })).rejects.toMatchObject({
    status: 409,
    response: { code: "IDEMPOTENCY_KEY_CONFLICT", savedCreditNoteId: "cn-1", message: "used" },
  });
});

it("an apply's 409 names the invoice of the first try", async () => {
  const idempotency = {
    hashFor: () => "h",
    acquireLock: async () => undefined,
    check: async () => ({ fingerprint: "other", invoiceId: "inv-a" }),
  } as any;
  const replay = creditNoteReplay(idempotency, "t1", "k1", "creditNoteApply:cn-1", {}, "used");
  await expect(replay.inTx({})).rejects.toMatchObject({
    status: 409,
    response: { code: "IDEMPOTENCY_KEY_CONFLICT", savedInvoiceId: "inv-a", message: "used" },
  });
});
