import type { AppliedCreditNoteDto } from "./dto/create-order.dto";
import type { PrismaService } from "../prisma/prisma.service";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import { lockOrderRow } from "../credit-notes/credit-note-locks";
import { retryCreditTx } from "../common/tx-retry";
import { SYSTEM_RECORDER } from "../invoices/payment-row-writer";

interface CreditSettleDeps {
  readonly prisma: PrismaService;
  readonly creditNotes: CreditNotesService;
}

export type SettleArgs = [
  orderId: string,
  customerId: string,
  appliedCreditNotes: AppliedCreditNoteDto[] | undefined,
];

/**
 * The credit tx shared by create() and reconcileOrderAfterEdit (SA-706 MUST 2): the Order row
 * FIRST (SA-218 house order; tenant-less sessions lock by id), so the sync's OrderCreditNote insert
 * (FK KEY SHARE on the Order and the note) never upgrades against a second create applying the same
 * note. SA-269: the WHOLE tx re-runs on a 40001/40P01 conflict (bounded); every step is idempotent.
 * `undefined` skips the sync (an unverified replay must not re-point credits); settle still runs.
 */
export async function syncAndSettleOrderCredits(
  self: CreditSettleDeps,
  orderId: string,
  customerId: string,
  appliedCreditNotes: AppliedCreditNoteDto[] | undefined,
): Promise<void> {
  const tenantId = self.prisma.getTenantId();
  await retryCreditTx(`credit sync order=${orderId}`, () =>
    self.prisma.tenantTransaction(
      async (tx) => {
        await lockOrderRow(tx, tenantId, orderId);
        if (appliedCreditNotes !== undefined) {
          await self.creditNotes.syncOrderCreditSelections(
            tx,
            orderId,
            customerId,
            appliedCreditNotes,
          );
        }
        await self.creditNotes.settleOrderCreditsInTx(tx, orderId, SYSTEM_RECORDER);
      },
      { isolationLevel: "Serializable" },
    ),
  );
}
