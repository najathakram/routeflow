import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

/**
 * The delegate methods createMockPrisma() replaces with jest.fn() on every model. The type below is
 * DERIVED from this list, so the runtime mock and the type can never disagree in either direction.
 */
const MODEL_METHODS = [
  "findMany",
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "create",
  "createMany",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
  "count",
  "aggregate",
  "groupBy",
  "upsert",
] as const;
type MockModelMethod = (typeof MODEL_METHODS)[number];

/**
 * B806: `jest.Mocked<PrismaService>` is SHALLOW, so `prisma.order.findUnique` kept the real Prisma
 * delegate type and every `.mockResolvedValue(...)` on it was a type error (6,328 of them, invisible
 * only because check-types excluded specs). Each model's delegate methods are typed as the jest.fn()
 * they are at runtime. The object this function builds is unchanged (same method list, now
 * hoisted to MODEL_METHODS so the type is derived from it).
 */
export type MockPrisma = jest.Mocked<PrismaService> & {
  [K in Uncapitalize<Prisma.ModelName>]: Record<MockModelMethod, jest.Mock>;
} & {
  /** the raw statements any mocked transaction runs (F03 link burns are raw SQL) */
  txExecuteRaw: jest.Mock;
};

/**
 * Creates a deeply-mocked PrismaService where every model property
 * (customer, order, product, etc.) and every method (findMany, create,
 * update, etc.) is a jest.fn().
 *
 * Usage:
 *   providers: [{ provide: PrismaService, useValue: createMockPrisma() }]
 */
/**
 * W-1504 PR-3a: the one advance writer (customers/advance-balance-write.ts) reads the advance's tenant and balance in
 * raw SQL for its audit row. Every raw read of "AdvancePayment" answers one row; any other raw read answers [].
 */
const ADVANCE_ROW = { tenantId: "test-tenant", balance: 0 };
// PR-3b: credit-audit.ts reads the note the same way (numbering's own "CreditNote" reads keep []).
const NOTE_ROW = { tenantId: "test-tenant", status: "ISSUED", amount: 0, amountUsed: 0 };
// W-1897: the order delete's Invoice lock lists the order's invoices in the same statement; the mock answers it with the
// invoices of the order the spec stubbed (`invoicesOfOrder`), so the teardown that walks the locked list still sees them.
const rawRead = (invoicesOfOrder?: () => Array<{ id: string; status?: string }>) =>
  jest.fn(async (sql?: TemplateStringsArray) => {
    const text = sql?.join?.("") ?? "";
    if (/FROM "Invoice" WHERE "orderId" =/.test(text) && /FOR UPDATE NOWAIT/.test(text))
      return (invoicesOfOrder?.() ?? []).map((i) => ({ id: i.id, status: i.status ?? "SENT" }));
    if (/"AdvancePayment"/.test(text)) return [{ ...ADVANCE_ROW }];
    return /"amountUsed" FROM "CreditNote" WHERE id =/.test(text) ? [{ ...NOTE_ROW }] : [];
  });

export function createMockPrisma(): MockPrisma {
  const modelMethods = MODEL_METHODS;
  const txExecuteRaw = jest.fn().mockResolvedValue(0);

  // Sensible defaults so services don't crash when a mock isn't explicitly set up
  const defaultReturnValues: Record<string, unknown> = {
    findMany: [],
    updateManyAndReturn: [],
    findUnique: null,
    findUniqueOrThrow: {},
    findFirst: null,
    findFirstOrThrow: {},
    create: {},
    createMany: { count: 0 },
    update: {},
    updateMany: { count: 0 },
    delete: {},
    deleteMany: { count: 0 },
    count: 0,
    aggregate: { _sum: {}, _count: {}, _avg: {}, _max: {}, _min: {} },
    groupBy: [],
    upsert: {},
  };

  const modelProxy = () =>
    Object.fromEntries(
      modelMethods.map((m) => {
        const fn = jest.fn();
        fn.mockResolvedValue(defaultReturnValues[m] ?? null);
        return [m, fn];
      }),
    );

  // SA-776: a tenants-by-id lookup (the cron / sweep status read) answers ACTIVE for each id unless a spec overrides.
  const tenantProxy = () => {
    const proxy = modelProxy();
    proxy.findMany.mockImplementation(async (args?: { where?: { id?: { in?: string[] } } }) =>
      (args?.where?.id?.in ?? []).map((id) => ({ id, status: "ACTIVE" })),
    );
    return proxy;
  };

  // 681: `assertRefsInTenant` proves ids with `findMany({ where: { id: { in } }, select: { id: true } })` and compares counts.
  // The default answers each id it is asked about (an id-only select), so a spec that is not about tenant refs keeps
  // passing; a spec that IS about them stubs a scoped findMany (the *.tenant-refs.spec.ts files). Any other read is untouched.
  const idEcho = <T extends ReturnType<typeof modelProxy>>(proxy: T, rebindStubs = false): T => {
    // `rebindStubs` (product only): a spec that stubs the rows a writer READS (`findMany.mockResolvedValue([...])`) still has
    // to answer the id-only proof, so mockResolvedValue is rebound to: id-only select -> echo the asked ids; any other read ->
    // the stubbed rows. Customer/category keep the plain stub, so a spec that stubs [] to model a foreign id still gets its 404.
    const withRows = (rows: unknown) =>
      proxy.findMany.mockImplementation(
        async (args?: { where?: { id?: { in?: string[] } }; select?: Record<string, unknown> }) => {
          const keys = Object.keys(args?.select ?? {});
          const ids = args?.where?.id?.in;
          if (keys.length === 1 && keys[0] === "id" && Array.isArray(ids)) {
            return ids.map((id) => ({ id }));
          }
          return rows as never;
        },
      );
    withRows([]);
    if (rebindStubs) {
      (
        proxy.findMany as unknown as { mockResolvedValue: (v: unknown) => unknown }
      ).mockResolvedValue = (rows: unknown) => withRows(rows);
    }
    return proxy;
  };

  // Prisma's update() returns the written row. B562 PR-2's order stock paths read the counter the
  // update returned (the SALE movement's stockAfter), so the product mock returns one by default.
  const productProxy = () => {
    const proxy = modelProxy();
    // #2717 M1: a real Product row always carries barcode/unitsPerBox/imageKeys; the dual-write
    // sync reads them from the UPDATE's result.
    proxy.update.mockResolvedValue({
      currentStock: 0,
      averageCost: null,
      barcode: null,
      unitsPerBox: null,
      imageKeys: [],
    });
    // #2717 M1: products.service.ts create() syncs ProductBarcode rows keyed off the CREATED row's
    // id — a spec that doesn't stub product.create needs a non-empty id, or the sync call 500s on
    // "productId required" instead of the no-op it should be (no barcode -> nothing to sync).
    proxy.create.mockResolvedValue({ id: "mock-product-id", barcode: null, unitsPerBox: null });
    return idEcho(proxy, true);
  };

  const allModels = () => ({
    user: modelProxy(),
    customer: idEcho(modelProxy()),
    customerAddress: modelProxy(),
    driver: modelProxy(),
    driverLocation: modelProxy(),
    product: productProxy(),
    productUnit: modelProxy(),
    // B1580: the tier-unit rows loadVariantLadders reads (default findMany -> [], no own tier unit).
    productTierUnit: modelProxy(),
    // SA-797: the pack word's tenant unit (findOne's packTenantUnitId, the update's value precondition).
    tenantUnit: modelProxy(),
    // #2717 M1: additive barcode-by-level / photo rows (product-catalog-sync.ts). Default
    // findMany() -> [] (modelProxy) matches "no rows yet" — a spec that seeds rows stubs
    // .findMany.mockResolvedValue([...]) same as any other model.
    productBarcode: modelProxy(),
    productImage: modelProxy(),
    // #2717 M2: recipe versions and their component lines. Default findMany() -> [] / findFirst()
    // -> null ("no recipe"); a spec that seeds one stubs the method like any other model.
    recipe: modelProxy(),
    recipeComponent: modelProxy(),
    order: modelProxy(),
    orderItem: modelProxy(),
    orderReviewFlag: modelProxy(), // SA-1124: default count 0 (no open flag), updateMany count 0
    // #2717 M3: frozen FIXED-line component rows (default findMany() -> [] = a plain line).
    orderItemComponent: modelProxy(),
    orderRevision: modelProxy(),
    changeRequest: modelProxy(),
    deliveryMutation: modelProxy(),
    deliveryBatch: modelProxy(),
    route: modelProxy(),
    routeStop: modelProxy(),
    routeCustomer: modelProxy(),
    routeRun: modelProxy(),
    routeRunStop: modelProxy(),
    transaction: modelProxy(),
    transactionItem: modelProxy(),
    payment: modelProxy(),
    invoice: modelProxy(),
    invoiceItem: modelProxy(),
    invoiceItemComponent: modelProxy(),
    invoicePayment: modelProxy(),
    invoiceWriteOffEvent: modelProxy(), // SA-1050 (read by assertNoWriteOffHistory)
    // SA-1313 / SA-1316 / W-1491 R1 (Sitting 2 collections tables).
    collectionEntry: modelProxy(),
    invoiceFollowUpState: modelProxy(),
    customerCollectionState: modelProxy(),
    staffAlertDay: modelProxy(),
    paymentReviewDismissal: modelProxy(),
    paymentCounter: modelProxy(),
    creditNote: modelProxy(),
    advancePayment: modelProxy(),
    customerRefund: modelProxy(), // SA-1552 PR1: the merge re-points it, the wipe deletes it
    supplierCredit: modelProxy(),
    estimate: modelProxy(),
    estimateItem: modelProxy(),
    vendorBill: modelProxy(),
    vendorBillItem: modelProxy(),
    billPayment: modelProxy(),
    expense: modelProxy(),
    expenseCategory: modelProxy(),
    mileageRate: modelProxy(),
    deviceToken: modelProxy(),
    userPreference: modelProxy(),
    syncLog: modelProxy(),
    refreshToken: modelProxy(),
    systemConfig: modelProxy(),
    standingOrderTemplate: modelProxy(),
    standingOrderItem: modelProxy(),
    customerPrice: modelProxy(),
    contactPerson: modelProxy(),
    customerTag: modelProxy(),
    customerTagAssignment: modelProxy(),
    customerComment: modelProxy(),
    tenant: tenantProxy(),
    return: modelProxy(),
    returnItem: modelProxy(),
    stockMovement: modelProxy(),
    stockLot: modelProxy(),
    supplier: modelProxy(),
    productMapping: modelProxy(),
    purchaseOrder: modelProxy(),
    purchaseOrderItem: modelProxy(),
    purchaseOrderReceipt: modelProxy(), // W-1482 PR A: the receive writes the receipt record
    purchaseOrderReceiptLine: modelProxy(),
    purchaseOrderCharge: modelProxy(), // SA-1268 (cleared by the financial-data wipe)
    purchaseOrderChargePosting: modelProxy(), // W-1483 P2 (cleared by the wipe, before the charges)
    tenantAddon: modelProxy(),
    tobaccoReport: modelProxy(),
    tenantConfig: modelProxy(),
    policyValue: modelProxy(),
    tenantFeatureConfig: modelProxy(), // L8: the fulfilment model read (null = unset)
    idempotencyKey: modelProxy(),
    // B215: OrdersController.create's staff merge branch replays a same-key
    // retry through this table first, written inside updateOrderItems' own
    // fold transaction (recordMergeIdempotencyKey) — see
    // orders.merge-idempotency.spec.ts.
    orderIdempotencyKey: modelProxy(),
    passwordResetToken: modelProxy(),
    userEmailVerificationToken: modelProxy(),
    userEmailChange: modelProxy(),
    saleDraft: modelProxy(),
    trackedCategory: idEcho(modelProxy()),
    trackedSubcategory: modelProxy(),
    // The add-only label sync (`syncCategoryLabel`) every Product.category writer runs in its tx: it finds no
    // label by default, so a writer's spec writes nothing extra unless it stubs a matching label.
    productCategory: modelProxy(),
    productCategoryLabel: modelProxy(),
    customerAuthorization: modelProxy(),
    authorizationOverride: modelProxy(),
    regulatedSalesLedger: modelProxy(),
    regulatedLedgerParkedReversal: modelProxy(),
    returnParkedRestock: modelProxy(),
    regulatedFiling: modelProxy(),
    numberingSequence: modelProxy(),
    importExternalRef: modelProxy(),
    productAlias: modelProxy(),
    migrationJob: modelProxy(),
    migrationStagingRecord: modelProxy(),
    importBatch: modelProxy(),
    importQueueItem: modelProxy(),
    buyerFavorite: modelProxy(),
    orderTemplate: modelProxy(),
    orderTemplateItem: modelProxy(),
    creditNoteItem: modelProxy(),
    orderCreditNote: modelProxy(),
    creditNoteApplyBlock: modelProxy(), // SA-436 (#2401)
    emailDelivery: modelProxy(), // SA-751r: the receipt send limits count SENT rows
    promotion: modelProxy(),
    promotionProduct: modelProxy(),
    // P6-1 (F0): messaging thread schema (message was previously missing).
    message: modelProxy(),
    messageThread: modelProxy(),
    messageTemplate: modelProxy(),
    notificationRule: modelProxy(),
    messageOptOut: modelProxy(),
    messagingSettings: modelProxy(),
    inboundTriage: modelProxy(),
    recurringInvoice: modelProxy(),
    recurringInvoiceItem: modelProxy(),
    buyerAccount: modelProxy(),
    buyerPaymentRequest: modelProxy(),
    buyerRefreshToken: modelProxy(),
    buyerPasswordResetToken: modelProxy(),
    buyerEmailVerificationToken: modelProxy(),
    customerLink: modelProxy(),
    replenishmentSnooze: modelProxy(),
    stockAlert: modelProxy(),
    stockCountSession: modelProxy(),
    stockCountLine: modelProxy(),
    // B120 (F10): reopenStop archives POD pointers via `tx.auditLog.create`, so the
    // model must exist on the object the default tenantTransaction/$transaction mocks
    // spread — a per-spec `(prisma as any).auditLog = ...` only reaches the returned
    // object, never this one.
    auditLog: modelProxy(),
    crmConnection: modelProxy(),
    crmHandoff: modelProxy(),
    // SA-750r3: the day-close window reads (`counterWindowClosed`)
    counterDayClose: modelProxy(),
    counterParkedCart: modelProxy(),
  });

  const txModels = () => ({
    user: modelProxy(),
    customer: modelProxy(),
    customerAddress: modelProxy(),
    driver: modelProxy(),
    product: productProxy(),
    productUnit: modelProxy(),
    productBarcode: modelProxy(),
    productImage: modelProxy(),
    recipe: modelProxy(),
    recipeComponent: modelProxy(),
    order: modelProxy(),
    orderItem: modelProxy(),
    orderItemComponent: modelProxy(),
    orderRevision: modelProxy(),
    changeRequest: modelProxy(),
    deliveryMutation: modelProxy(),
    routeRun: modelProxy(),
    routeRunStop: modelProxy(),
    routeStop: modelProxy(),
    transaction: modelProxy(),
    payment: modelProxy(),
    invoice: modelProxy(),
    invoiceItem: modelProxy(),
    invoiceItemComponent: modelProxy(),
    invoicePayment: modelProxy(),
    invoiceWriteOffEvent: modelProxy(), // SA-1050 (read by assertNoWriteOffHistory)
    // SA-1313 / SA-1316 / W-1491 R1 (Sitting 2 collections tables).
    collectionEntry: modelProxy(),
    invoiceFollowUpState: modelProxy(),
    customerCollectionState: modelProxy(),
    staffAlertDay: modelProxy(),
    paymentReviewDismissal: modelProxy(),
    paymentCounter: modelProxy(),
    creditNote: modelProxy(),
    vendorBill: modelProxy(),
    vendorBillItem: modelProxy(),
    billPayment: modelProxy(),
    refreshToken: modelProxy(),
    idempotencyKey: modelProxy(),
    trackedCategory: idEcho(modelProxy()),
    trackedSubcategory: modelProxy(),
    // The add-only label sync (`syncCategoryLabel`) every Product.category writer runs in its tx: it finds no
    // label by default, so a writer's spec writes nothing extra unless it stubs a matching label.
    productCategory: modelProxy(),
    productCategoryLabel: modelProxy(),
    customerAuthorization: modelProxy(),
    authorizationOverride: modelProxy(),
    regulatedSalesLedger: modelProxy(),
    regulatedLedgerParkedReversal: modelProxy(),
    returnParkedRestock: modelProxy(),
    regulatedFiling: modelProxy(),
    numberingSequence: modelProxy(),
    importExternalRef: modelProxy(),
    productAlias: modelProxy(),
    migrationJob: modelProxy(),
    migrationStagingRecord: modelProxy(),
    importBatch: modelProxy(),
    importQueueItem: modelProxy(),
    creditNoteItem: modelProxy(),
    orderCreditNote: modelProxy(),
    creditNoteApplyBlock: modelProxy(), // SA-436 (#2401)
    promotion: modelProxy(),
    promotionProduct: modelProxy(),
    // Raw query support inside transactions
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: rawRead(),
  });

  const models = allModels();
  let lastOrder: any = null; // the order a spec stubbed on `order.findUnique` (set below)
  const lockedInvoices = () => lastOrder?.invoices ?? [];
  // W-1504 PR-3a: the one create door writes the new advance's audit row, which needs its id. (A mock's default
  // answer, not a writer: the SA-837b census counts real creates, so the delegate is reached by its key.)
  const advanceMock = models.advancePayment;
  advanceMock.create.mockImplementation(async (a: any) => ({ id: "advance-1", ...a?.data }));

  // Row 372: an order edit's LOCKED line read (`tx.orderItem.findMany({ where: { orderId }, select: { ...,
  // invoicedQty } })`) sees the order's own lines, like Postgres would. Without this a spec that mocks only
  // `order.findUnique`, or stubs `orderItem.findMany` with the recompute-shaped rows (`{ subtotal, status }`, no id),
  // reads an EMPTY / id-less locked set and the vanished-line guard (409) fires on every line id. A spec that stubs
  // lines WITH ids keeps exactly what it stubbed.
  const orderFindUnique = models.order.findUnique;
  const stubOrder = orderFindUnique.mockResolvedValue.bind(orderFindUnique);
  orderFindUnique.mockResolvedValue = (v: any) => {
    lastOrder = v;
    return stubOrder(v);
  };
  const isHeldRead = (a: any) => !!a?.select && a.select.invoicedQty === true;
  const heldOr = (rows: any, a: any) =>
    isHeldRead(a) && Array.isArray(rows) && rows.some((r) => r?.id == null)
      ? (lastOrder?.lineItems ?? rows)
      : rows;
  const itemFindMany = models.orderItem.findMany;
  itemFindMany.mockImplementation(async (a: any) =>
    isHeldRead(a) ? (lastOrder?.lineItems ?? []) : [],
  );
  const stubRows = itemFindMany.mockResolvedValue.bind(itemFindMany);
  itemFindMany.mockResolvedValue = (rows: any) =>
    itemFindMany.mockImplementation(async (a: any) => heldOr(rows, a));
  void stubRows;

  const mock: any = {
    ...models,
    // forSystem(reason, fn) runs fn against the same mock (the real door passes the unscoped client itself)
    forSystem: jest.fn((_reason: string, fn: (db: any) => unknown) => fn(mock)),
    // forTenant() returns the same model surface — tests can stub individual methods
    // using prisma.customer.findMany.mockResolvedValue(...) and it will work
    // whether the service calls prisma.customer directly or prisma.forTenant().customer
    forTenant: jest.fn().mockReturnValue(models),
    getTenantId: jest.fn().mockReturnValue("test-tenant"),
    // tenantTransaction wraps $transaction with tenant context — behaves the same in tests
    tenantTransaction: jest.fn((fn: any) =>
      fn({
        ...models,
        $executeRaw: txExecuteRaw,
        $queryRaw: rawRead(lockedInvoices),
      }),
    ),
    $transaction: jest.fn((fn: any) =>
      fn({
        ...models,
        $executeRaw: txExecuteRaw,
        $queryRaw: rawRead(lockedInvoices),
      }),
    ),
    // the raw statements either transaction runs (F03 link burns are raw SQL); one shared mock so a spec can read them
    txExecuteRaw,
    $connect: jest.fn(),
    $disconnect: jest.fn(),
    $queryRaw: rawRead(),
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  return mock;
}
