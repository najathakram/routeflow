/** A products return through the real capture service (STORE_CREDIT): the screen's own door, for the DB specs. */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { IdempotencyService } from "../../common/idempotency.service";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { NumberingService } from "../../import/numbering.service";
import { PrismaService } from "../../prisma/prisma.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import { TenantContextService } from "../../tenant/tenant-context.service";

export async function captureProductsReturn(
  prisma: PrismaService,
  tenantCtx: TenantContextService,
  s: { tenantId: string; customerId: string; principal: JwtPayload },
  orderId: string,
  productId: string,
  pieces: number,
  reason = "DAMAGED", // DAMAGED puts nothing back on the shelf
): Promise<void> {
  const numbering = new NumberingService(prisma);
  const ledger = new RegulatedLedgerService(prisma);
  const creditNotes = Object.assign(Object.create(CreditNotesService.prototype), {
    prisma,
    gateway: { emitCreditNoteCreated: jest.fn() },
    ledger,
    commissionEngine: { syncInvoiceCommissionSafe: jest.fn(), syncOrderInvoices: jest.fn() },
    numbering,
    logger: new Logger("w2611-credit-notes"),
  });
  const svc = Object.assign(Object.create(InlineReturnsService.prototype), {
    prisma,
    gateway: { emitCreditNoteCreated: jest.fn() },
    ledger,
    creditNotes,
    numbering,
    addonService: { hasAddon: async () => true },
    quoteService: new InlineReturnsQuoteService(prisma, {
      get: async () => null,
      getAll: async () => ({}),
    } as any),
    idempotency: new IdempotencyService(),
  }) as InlineReturnsService;
  await tenantCtx.run(s.tenantId, () =>
    svc.capture(
      {
        customerId: s.customerId,
        orderId,
        items: [{ productId, boxes: 0, pieces }],
        returnKey: randomUUID(),
        reason,
        resolution: "STORE_CREDIT",
      } as any,
      s.principal,
    ),
  );
}
