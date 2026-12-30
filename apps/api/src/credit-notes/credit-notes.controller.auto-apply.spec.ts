/**
 * B1660 PR-3d: POST /credit-notes returns the saved note plus the save-time pass's answer under `autoApplyResult`.
 * The note's own `autoApplied` (a boolean column: "an application of this note was automatic") must come through
 * unchanged, never overwritten by the pass's object (the web CreditNote type reads it as a boolean).
 */
import { CreditNotesController } from "./credit-notes.controller";
import { SYSTEM_RECORDER } from "../invoices/payment-row-writer";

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
    const controller = new CreditNotesController(service as never, {} as never, {} as never);

    const out = await controller.create({ customerId: "c1", amount: 40 } as never, undefined);

    expect(service.autoApplyMemoAcrossInvoices).toHaveBeenCalledWith("cn-1", SYSTEM_RECORDER);
    expect(out).toMatchObject({ id: "cn-1", autoApplied: false, autoApplyResult: pass });
  });

  it("IF-2c0 pin: the create calls the service with no caller transaction, so the replay lookup and the write share the service's own", async () => {
    const service = {
      create: jest.fn().mockResolvedValue({ id: "cn-1" }),
      autoApplyMemoAcrossInvoices: jest.fn().mockResolvedValue({ enabled: false }),
    };
    const controller = new CreditNotesController(service as never, {} as never, {} as never);
    const dto = { customerId: "c1", amount: 40 } as never;

    await controller.create(dto, "key-1");

    expect(service.create).toHaveBeenCalledTimes(1);
    const [dtoArg, internal, request] = service.create.mock.calls[0];
    expect(dtoArg).toBe(dto);
    expect(internal).toEqual({}); // no tx, no pooled refund: nothing the caller owns
    expect(internal).not.toHaveProperty("tx");
    expect(request).toEqual({ idempotencyKey: "key-1" });
  });
});
