import {
  clientSwitchOn,
  INVOICE_CHANGE_CUSTOMER_MODE_KEY,
  SALE_ACTIVE_CUSTOMERS_ONLY_MODE_KEY,
} from "@routeflow/types";
import { useTenantFeatures } from "./tenant-features";

/**
 * W-1954 A3/A4: the ONE web reader of the two client switches, from `GET /tenants/me/features` `modes`. Until the answer is in,
 * a switch reads on (today's behavior), so a slow or failed read never takes a button away or lists a customer the business
 * has not chosen to list. Both are advisory: the server refuses a tenant user's move when the first is off
 * (`CHANGE_CUSTOMER_OFF`); the second only changes what the pickers list.
 */

/** "Let staff move an invoice to another customer": false hides every Change customer entry (support keeps the server path). */
export function useChangeCustomerOn(): boolean {
  const { data } = useTenantFeatures();
  return clientSwitchOn(data?.modes?.[INVOICE_CHANGE_CUSTOMER_MODE_KEY]);
}

/** "New sales show active customers only": false also lists INACTIVE customers (never SUSPENDED) at a new sale. */
export function useSaleActiveCustomersOnly(): boolean {
  const { data } = useTenantFeatures();
  return clientSwitchOn(data?.modes?.[SALE_ACTIVE_CUSTOMERS_ONLY_MODE_KEY]);
}
