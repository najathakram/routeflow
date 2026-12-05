import {
  INVOICE_CC_AUTOMATIC_CONFIG_KEY,
  INVOICE_CC_RECIPIENTS_CONFIG_KEY,
  readCcAutomaticSends,
  readStoredCcRecipients,
} from "../system-config/invoice-cc";

/**
 * IF-8b (decision 2026-12-01 invoice-first, section 11.4, PR 27): the addresses that ride on CC of ONE invoice email.
 * The business's list goes on a staff send (the send-email route, which carries the dialog's choices); an automatic send
 * (recurring invoices, the completion email) carries it only when `invoice.ccAutomaticSends` is on. Staff may drop
 * addresses for this one send; the saved list is never touched. The customer's own address is never on its own CC.
 * A failed read is an empty list: the customer's email always goes. The transport (IF-8a) screens every address again.
 */
export async function resolveInvoiceCc(
  svc: { get(key: string): Promise<string | null> },
  p: { staffSend: boolean; remove?: readonly string[]; to: string; also?: string | null },
): Promise<string[]> {
  try {
    if (!p.staffSend && !readCcAutomaticSends(await svc.get(INVOICE_CC_AUTOMATIC_CONFIG_KEY))) {
      return [];
    }
    const list = readStoredCcRecipients(await svc.get(INVOICE_CC_RECIPIENTS_CONFIG_KEY));
    const drop = new Set<string>([p.to.trim().toLowerCase()]);
    if (p.also) drop.add(p.also.trim().toLowerCase()); // R-1766: the customer on file, when staff typed another To
    if (p.staffSend) for (const r of p.remove ?? []) drop.add(String(r).trim().toLowerCase());
    return list.filter((a) => !drop.has(a.toLowerCase()));
  } catch {
    return [];
  }
}
