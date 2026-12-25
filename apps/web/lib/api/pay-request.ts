// W-2917: Ask to Pay. The server decides who gets the mail, every amount and every sentence.
import type { PayRequestResult, PayRequestView } from "@routeflow/types";
import { superAdminClient } from "@/lib/admin-api";

const path = (tenantId: string) => `/platform-admin/tenants/${tenantId}/pay-request`;

export async function fetchPayRequest(tenantId: string): Promise<PayRequestView> {
  return (await superAdminClient.get(path(tenantId))).data;
}

export async function sendPayRequest(
  tenantId: string,
  body: { note?: string; anyway?: true },
): Promise<PayRequestResult> {
  return (await superAdminClient.post(path(tenantId), body)).data;
}
