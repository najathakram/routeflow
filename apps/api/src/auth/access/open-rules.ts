import { tenantTodayDay } from "../../common/calendar-date";
import { isRow, type Row } from "../../common/staff-only-fields";
import { tenantTimeZone } from "../../common/tenant-time-zone";
import type { PrismaService } from "../../prisma/prisma.service";
import type { JwtPayload } from "../jwt-payload.interface";
import * as answers from "./open-answers";
import type { OwnDraft } from "./own-draft";

/**
 * W-3531: what a person with a ready-made access may send to an open handler, and what comes back (open-answers.ts). Keyed
 * like `OPEN_HANDLERS`; a handler with no entry takes and answers what it does for everyone. A rule sees the raw request,
 * before the body is validated. An unknown field that holds a value is a refusal, so a new one is closed until listed.
 */
export interface Asked {
  prisma: PrismaService;
  user: JwtPayload;
  params: Record<string, string>;
  draft: OwnDraft | null;
  /** W-3599: the admin's switch "Can change any invoice". */
  mayEdit: boolean;
}
type Rule = (value: any, asked: Asked) => boolean | Promise<boolean>;
export interface OpenRule {
  body?: Rule;
  /** What the address may carry. The rest is left out, never refused: a saved sort or an old link may hold it. */
  query?: Record<string, Check>;
  answer?: answers.Answer;
  /** Reads whether the invoice in the address is a draft this person saved (own-draft.ts). */
  ownDraft?: true;
}

type Check = true | ((value: any) => boolean);
const empty = (v: unknown) =>
  v == null || v === "" || v === 0 || v === false || (Array.isArray(v) && v.length === 0);
/** For a field where 0 means something (no commission, no credit, no deposit). */
const absent = (v: unknown) => v == null;
const oneOf =
  (...values: unknown[]) =>
  (v: unknown) =>
    empty(v) || values.includes(v);
const any = (names: string): Record<string, Check> =>
  Object.fromEntries(names.split(" ").map((name) => [name, true]));

const passes = (known: Record<string, Check>, key: string, value: unknown) => {
  const check = Object.hasOwn(known, key) ? known[key]! : empty;
  return check === true || check(value);
};
/** No body, or an object whose every field is listed and passes its check, or holds nothing. */
const fits = (value: unknown, known: Record<string, Check>): boolean =>
  value == null ||
  (isRow(value) && Object.entries(value).every(([key, v]) => passes(known, key, v)));
/** The query without what isn't listed or doesn't pass. */
export const listedQuery = (query: object | undefined, known: Record<string, Check>) =>
  Object.fromEntries(Object.entries(query ?? {}).filter(([key, v]) => passes(known, key, v)));
const takes =
  (known: Record<string, Check>): Rule =>
  (value) =>
    fits(value, known);
const rows = (check: (row: Row) => boolean) => (v: unknown) =>
  v == null || (Array.isArray(v) && v.every((row) => isRow(row) && check(row)));

const SALE_LINE = any("productId qty unitLabel boxes pieces unitPrice notes itemNote");
const SALE: Record<string, Check> = {
  ...any(
    "customerId deliveredNow deliveredOn notes requestedDeliveryDate dueDate terms paymentTermsLabel",
  ),
  ...any("referenceNumber subject send asDraft warningHash"),
  commissionRatePct: absent,
  items: rows((line) => !!line.productId && fits(line, SALE_LINE)),
};
/** A sale dated today or later: an earlier day is the admin's. Only a plain day, as the web sends it. */
const sale: Rule = async (body, { prisma, user }) => {
  if (!fits(body, SALE)) return false;
  const day = body?.deliveredOn;
  if (empty(day)) return true;
  const today = tenantTodayDay(await tenantTimeZone(prisma, { tenantId: user.tenantId }));
  return /^\d{4}-\d\d-\d\d$/.test(day) && day >= today;
};
const finishes = takes(any("warningHash expectedUpdatedAt expectedOrderRevisionNumber"));

/** An invoice is mailed to its own customer only: the customer's address or one of the contacts'. */
const toItsCustomer: Rule = async (body, { prisma, params }) => {
  if (!fits(body, any("email ccRemove variant expectedUpdatedAt shownLastSentAt"))) return false;
  if (empty(body?.email)) return true;
  const row = await prisma.forTenant().invoice.findFirst({
    where: { id: params.id },
    select: {
      customer: { select: { email: true, contactPersons: { select: { email: true } } } },
    },
  });
  const plain = (email: string | null) => email?.trim().toLowerCase();
  const stored = row ? [row.customer, ...row.customer.contactPersons] : [];
  return stored.some((who) => plain(who.email) === plain(String(body.email)));
};

const NEW_CUSTOMER: Record<string, Check> = {
  ...any(
    "email username businessName contactName phone mobile notes fulfillPath addresses customerType",
  ),
  ...any("displayName salutation firstName lastName taxId invoiceUnitDefault"),
  currency: oneOf("USD"),
  pricingTier: oneOf(1),
  creditLimit: absent,
  defaultDepositPercent: absent,
};

const PAYMENT: Record<string, Check> = {
  ...any("method reference checkNumber checkDate bankName notes paidAt settledAt recordAnyway"),
  status: oneOf("PAID"),
};
const ONE_INVOICE = { ...PAYMENT, ...any("customerId totalAmount allocations scopeInvoiceIds") };
/** "The customer paid more than this invoice": one invoice, paid in full, and the rest kept as the customer's credit. */
const paidInFullAndMore: Rule = (body) => {
  if (!isRow(body) || !fits(body, ONE_INVOICE)) return false;
  const [row, ...others] = Array.isArray(body.allocations) ? body.allocations : [];
  const [scope, ...wider] = Array.isArray(body.scopeInvoiceIds) ? body.scopeInvoiceIds : [];
  return (
    isRow(row) &&
    others.length + wider.length === 0 &&
    fits(row, any("invoiceId amount seenBalance")) &&
    !!scope &&
    scope === row.invoiceId &&
    typeof row.seenBalance === "number" &&
    row.seenBalance > 0 &&
    row.amount === row.seenBalance &&
    typeof body.totalAmount === "number" &&
    body.totalAmount > row.seenBalance
  );
};
const onOwnPayment: Rule = async (_body, { prisma, user, params }) =>
  !!(await prisma.forTenant().invoicePayment.findFirst({
    where: { id: params.paymentId, recordedById: user.sub },
    select: { id: true },
  }));

/** The web form sends the whole invoice: a figure that isn't his passes when it is empty or still the stored one. */
const draftEdit: Rule = (body, { draft, mayEdit }) => {
  if (mayEdit) return true; // the save judges it as it judges the admin's
  if (!draft) return false;
  const kept = (stored: unknown) => (v: unknown) => empty(v) || Number(v) === Number(stored);
  const day = draft.issueDate.toISOString().slice(0, 10);
  const line = (row: Row) => {
    const was = draft.items.find((i) => i.id === row.id);
    const same = (...names: (keyof OwnDraft["items"][number])[]) =>
      Object.fromEntries(names.map((name) => [name, kept(was?.[name])]));
    const known = {
      ...DRAFT_LINE,
      ...same("taxRate", "promoFreeUnits", "unitsPerBox"),
      discount: kept(was?.lineDiscount ?? was?.discount), // W-3647: the page's box, in full
    };
    if (row.productId) return fits(row, known);
    // a charge without a product: only one the admin put there, unchanged
    return !!was && !was.productId && fits(row, { ...known, ...same("qty", "unitPrice") });
  };
  return fits(body, {
    ...any("notes terms paymentTermsLabel dueDate referenceNumber subject"),
    ...any("expectedUpdatedAt expectedOrderRevisionNumber"),
    issueDate: (v) => empty(v) || String(v).slice(0, 10) === day,
    discount: kept(draft.discount),
    shippingFee: kept(draft.shippingFee),
    items: rows(line),
  });
};
const DRAFT_LINE = any(
  "id productId description qty unitLabel unitPrice priceTyped boxes pieces notes",
);

const INVOICE_LIST: Record<string, Check> = {
  ...any(
    "page limit search searchProducts status statuses isOverdue dueWithinDays customerId dateFrom dateTo dueFrom dueTo sortOrder",
  ),
  sortBy: oneOf(
    ..."invoiceNumber date issueDate dueDate createdAt customer total amount status".split(" "),
  ),
};
const CUSTOMER_LIST: Record<string, Check> = {
  ...any("page limit search exactName status tag customerType sortDir"),
  sortBy: oneOf(
    ..."businessName contactName displayName customerType pricingTier createdAt updatedAt".split(
      " ",
    ),
  ),
};

export const OPEN_RULES: Readonly<Record<string, OpenRule>> = {
  "OrdersController.sell": { body: sale, answer: answers.invoice },
  "OrdersController.finalizeSell": { body: finishes, answer: answers.invoice },
  "InvoiceIssueSaleController.issueSale": { body: finishes, answer: answers.invoice },
  "InvoicesController.findAll": { query: INVOICE_LIST, answer: answers.invoicePage },
  "InvoiceSoldController.sold": { query: any("ids search"), answer: answers.sold },
  "InvoicesController.findOne": { ownDraft: true, answer: answers.invoiceDetail },
  "InvoicesController.update": { ownDraft: true, body: draftEdit, answer: answers.savedInvoice },
  "InvoicesController.saveAddresses": {
    ownDraft: true,
    body: (_, { draft, mayEdit }) => mayEdit || !!draft,
    answer: answers.savedAddresses,
  },
  "InvoicesController.editPreview": { body: (_, who) => who.mayEdit, answer: answers.editPreview },
  "InvoicesController.getPdf": { query: any("refresh variant") },
  "InvoicesController.send": { body: takes(any("expectedUpdatedAt")), answer: answers.invoice },
  "InvoicesController.sendEmail": { body: toItsCustomer, answer: answers.sentEmail },
  "InvoicesController.recordPayment": {
    body: takes({ ...PAYMENT, amount: true }),
    answer: answers.recordedPayment,
  },
  "InvoicesController.recordStandalonePayment": {
    body: paidInFullAndMore,
    answer: answers.recordedWithCredit,
  },
  "InvoicesController.uploadPaymentImage": { body: onOwnPayment },
  "PaymentKeyStatusController.resolve": { answer: answers.paymentKey },
  "CustomersController.findAll": { query: CUSTOMER_LIST, answer: answers.customerPage },
  "CustomersController.findOne": { answer: answers.customer },
  "CustomersController.create": {
    body: takes(NEW_CUSTOMER),
    answer: answers.createdCustomer,
  },
  "CustomersController.getCustomerPrices": { answer: answers.customerPrice },
  "CustomerPriceHistoryController.getPriceSummary": {
    query: any("productIds excludeInvoiceId"),
    answer: answers.priceSummary,
  },
  "SettingsController.getSettings": { answer: answers.settings },
  "SettingsController.getInvoiceSettings": { answer: answers.invoiceSettings },
};
