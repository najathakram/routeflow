/**
 * B1660 PR-3d: POST /credit-notes returns the saved note plus the save-time pass's answer under `autoApplyResult`.
 * The note's own `autoApplied` (a boolean column: "an application of this note was automatic") must come through
 * unchanged, never overwritten by the pass's object (the web CreditNote type reads it as a boolean).
 */
import { CreditNotesController } from "./credit-notes.controller";

describe("CreditNotesController.create (PR-3d)", () => {
  it("keeps the note's own autoApplied boolean and adds the pass's answer as autoApplyResult", async () => {
    const note = { id: "cn-1", creditNoteNumber: "CN-1", amount: 40, autoApplied: false };
    const pass = {
      enabled: true,
      applications: [{ invoiceId: "inv-1", invoiceNumber: "INV-1", applied: 40 }],
      remaining: 0,
      noUnpaidInvoices: false,
      held: false,
    };
    const service = {
      create: jest.fn().mockResolvedValue(note),
      autoApplyMemoAcrossInvoices: jest.fn().mockResolvedValue(pass),
    };
    const controller = new CreditNotesController(service as never, {} as never);

    const out = await controller.create({ customerId: "c1", amount: 40 } as never, undefined);

    expect(service.autoApplyMemoAcrossInvoices).toHaveBeenCalledWith("cn-1");
    expect(out).toMatchObject({ id: "cn-1", autoApplied: false, autoApplyResult: pass });
  });
});
