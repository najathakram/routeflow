import {
  BadRequestException,
  Injectable,
  type ArgumentMetadata,
  type PipeTransform,
} from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import {
  IsIn,
  IsString,
  Matches,
  MaxLength,
  Validate,
  ValidateIf,
  validateSync,
} from "class-validator";
import { PaymentMethod } from "@prisma/client";
import { ListPrefValue, listPrefKeys } from "../list-pref";
import { LIST_PAGE_SIZES, PRODUCT_LIST_PAGE_SIZES } from "../../system-config/list-page-size";

/** IF-9b: the rows-per-page choices (system-config/list-page-size.ts, pinned to the shared list). */
const LIST_PAGE_SIZE_VALUES = LIST_PAGE_SIZES.map(String);
const PRODUCT_LIST_PAGE_SIZE_VALUES = PRODUCT_LIST_PAGE_SIZES.map(String);

/** ValidateIf (not IsOptional) so an explicit null is rejected rather than skipped. */
const whenPresent = () => ValidateIf((_o, v) => v !== undefined);

/**
 * Body of PATCH /users/me/preferences — a flat string map with an ALLOW-LIST of keys (SA-602a).
 * Every key a client sends is declared here; an unknown key is a 400 (see PreferencesBodyPipe).
 * The `lowStockDigestEnabled` property name must equal `LOW_STOCK_DIGEST_PREF_KEY` (pinned by
 * users.controller.preferences.spec.ts).
 *
 * Senders / readers:
 *  - lowStockDigestEnabled: web LowStockDigestToggle -> LowStockDigestService (opt-out, "false")
 *  - invoiceDueDigestEnabled: web DueDigestToggle -> invoices/due-alert.service.ts (opt-out, "false"; W-2349)
 *  - pushEnabled: mobile lib/notification-prefs.ts -> NotificationsService (opt-out, "false")
 *  - staffOrderEmail: web Notifications toggle (WS4) -> messaging resolveStaffRecipients (opt-out, "false")
 *  - staffBuyerChangeEmail: same toggle group (WS4) -> messaging resolveStaffRecipients (opt-out, "false")
 *  - invoiceEmailCopy: web Notifications "Copies of emails you send" + mobile operator settings -> invoices/
 *    invoice-staff-copy.ts (W-1443; OPT-IN: absent = off, only "true" turns it on)
 *  - locale: web lib/i18n (en | es) -> web lib/i18n
 *  - bill.lastSupplierId: web vendor-bills create modal -> same modal (prefill)
 *  - payment.lastMethod: web vendor-bill record-payment -> same modal (default method)
 *  - orders.posMode: web/mobile Create Order POS mode switch -> the same switch (seed). The server never
 *    infers a PICKUP order from it: clients send the explicit fulfil path (SA-763r). Unset = off.
 *  - list.customers.pageSize / list.invoices.pageSize / list.customerInvoices.pageSize: web list pager (IF-9b) ->
 *    the same list (rows per page; unset = the business default, else 20). Values are LIST_PAGE_SIZES.
 *  - list.invoices.sort: the Invoices list's last sort ("<column>:<asc|desc>") -> the same list when the URL has none (W-2143)
 *  - list.customerInvoices.sort: the sort on a customer's Invoices tab ("<column>:<asc|desc>") -> the same tab (W-3824)
 *  - list.products.view ("grid" | "table") / list.suppliers.view ("list" | "grid"): the last view picked on the
 *    Products and Suppliers pages -> the same page (unset = Products grid, Suppliers list) (W-2344)
 *  - list.<screenId> (creditNotes, invoices, customers): the list kit's column store (W-1374 P-61c) -> the same list
 *    (JSON ListPrefV1 string, <= 8192 bytes, checked by list-pref.ts; unset = nothing hidden).
 *  - list.products.pageSize: the Products pager -> Products (unset = the business default, else 50). Values are
 *    PRODUCT_LIST_PAGE_SIZES (adds 200); Products' "Show all" is never saved.
 */
export class UpdatePreferencesDto {
  @whenPresent()
  @IsIn(["true", "false"], { message: 'lowStockDigestEnabled must be exactly "true" or "false"' })
  lowStockDigestEnabled?: string;

  @whenPresent()
  @IsIn(["true", "false"], { message: 'invoiceDueDigestEnabled must be exactly "true" or "false"' })
  invoiceDueDigestEnabled?: string;

  @whenPresent()
  @IsIn(["true", "false"], { message: 'pushEnabled must be exactly "true" or "false"' })
  pushEnabled?: string;

  @whenPresent()
  @IsIn(["true", "false"], { message: 'staffOrderEmail must be exactly "true" or "false"' })
  staffOrderEmail?: string;

  @whenPresent()
  @IsIn(["true", "false"], { message: 'staffBuyerChangeEmail must be exactly "true" or "false"' })
  staffBuyerChangeEmail?: string;

  @whenPresent()
  @IsIn(["true", "false"], { message: 'invoiceEmailCopy must be exactly "true" or "false"' })
  invoiceEmailCopy?: string;

  @whenPresent()
  @IsIn(["en", "es"], { message: "locale must be one of en, es" })
  locale?: string;

  @whenPresent()
  @IsString()
  @MaxLength(64)
  "bill.lastSupplierId"?: string;

  @whenPresent()
  @IsIn(Object.values(PaymentMethod), {
    message: "payment.lastMethod must be a PaymentMethod value",
  })
  "payment.lastMethod"?: string;

  @whenPresent()
  @IsIn(["true", "false"], { message: 'orders.posMode must be exactly "true" or "false"' })
  "orders.posMode"?: string;

  @whenPresent()
  @IsIn(LIST_PAGE_SIZE_VALUES, {
    message: "list.customers.pageSize must be one of 10, 20, 50, 100",
  })
  "list.customers.pageSize"?: string;

  @whenPresent()
  @IsIn(LIST_PAGE_SIZE_VALUES, { message: "list.invoices.pageSize must be one of 10, 20, 50, 100" })
  "list.invoices.pageSize"?: string;

  @whenPresent()
  @Matches(/^(issueDate|invoiceNumber|status|dueDate|total):(asc|desc)$/, {
    message: "list.invoices.sort must be a sortable column and :asc or :desc",
  })
  "list.invoices.sort"?: string;

  @whenPresent()
  @IsIn(["grid", "table"], { message: "list.products.view must be one of grid, table" })
  "list.products.view"?: string;

  @whenPresent()
  @IsIn(["list", "grid"], { message: "list.suppliers.view must be one of list, grid" })
  "list.suppliers.view"?: string;

  @whenPresent()
  @IsIn(PRODUCT_LIST_PAGE_SIZE_VALUES, {
    message: "list.products.pageSize must be one of 10, 20, 50, 100, 200",
  })
  "list.products.pageSize"?: string;

  @whenPresent()
  @IsIn(LIST_PAGE_SIZE_VALUES, {
    message: "list.customerInvoices.pageSize must be one of 10, 20, 50, 100",
  })
  "list.customerInvoices.pageSize"?: string;

  @whenPresent()
  @Matches(/^(issueDate|invoiceNumber|dueDate|total):(asc|desc)$/, {
    message: "list.customerInvoices.sort must be a sortable column and :asc or :desc",
  })
  "list.customerInvoices.sort"?: string;

  @whenPresent()
  @Validate(ListPrefValue, ["creditNotes"])
  "list.creditNotes"?: string;

  @whenPresent()
  @Validate(ListPrefValue, ["invoices"])
  "list.invoices"?: string;

  @whenPresent()
  @Validate(ListPrefValue, ["customers"])
  "list.customers"?: string;
}

/**
 * The allow-listed preference keys. API code must not value-import `@routeflow/types` (TS source,
 * no dist), so this is the api's runtime copy; users.controller.preferences.spec.ts pins it
 * set-equal to the shared `PREFERENCE_KEYS` that web and mobile write through.
 */
export const PREFERENCE_KEYS = [
  "lowStockDigestEnabled",
  "invoiceDueDigestEnabled",
  "pushEnabled",
  "staffOrderEmail",
  "staffBuyerChangeEmail",
  "invoiceEmailCopy",
  "locale",
  "bill.lastSupplierId",
  "payment.lastMethod",
  "orders.posMode",
  "list.customers.pageSize",
  "list.invoices.pageSize",
  "list.invoices.sort",
  "list.products.view",
  "list.suppliers.view",
  "list.products.pageSize",
  "list.customerInvoices.pageSize",
  "list.customerInvoices.sort",
  ...listPrefKeys(),
] as const;

/**
 * Real allow-list: rejects unknown keys with 400, validates each known key, and returns ONLY the
 * validated allow-listed keys. The controller types its body as `Record<string, string>` so the
 * global whitelist/forbidNonWhitelisted pipe skips it; this param-level pipe does the work.
 */
@Injectable()
export class PreferencesBodyPipe implements PipeTransform {
  transform(value: unknown, _meta?: ArgumentMetadata): Record<string, string> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new BadRequestException("preferences body must be an object");
    }
    const allowed = new Set<string>(PREFERENCE_KEYS);
    const unknown = Object.keys(value).filter((k) => !allowed.has(k));
    if (unknown.length) {
      throw new BadRequestException(`unknown preference key(s): ${unknown.join(", ")}`);
    }
    const dto = plainToInstance(UpdatePreferencesDto, value);
    const errors = validateSync(dto);
    if (errors.length) {
      throw new BadRequestException(errors.flatMap((e) => Object.values(e.constraints ?? {})));
    }
    const out: Record<string, string> = {};
    for (const k of PREFERENCE_KEYS) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = v as string;
    }
    return out;
  }
}
