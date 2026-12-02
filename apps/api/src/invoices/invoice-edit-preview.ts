import { NotFoundException } from "@nestjs/common";

/** IF-2p red stub: today there is no preview (404). */
export async function previewInvoiceEdit(..._args: unknown[]): Promise<never> {
  throw new NotFoundException();
}
