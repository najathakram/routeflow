/**
 * W-2128: the ONE place that says "the gateway moved this money". The fact is a SETTLED BuyerPaymentRequest of kind
 * CARD (the webhook decides SETTLED), joined by the payment group it wrote, or, for the excess advance of a card
 * settle that has no source payment, by `providerPaymentId` equal to the advance's `reference` (the PaymentIntent id).
 * Never `recordedVia` (a staff-approved buyer CASH row carries BUYER_ONLINE too) and never notes or reference
 * prefixes (L-125). A settled request with a null `paymentGroupId` gives no label.
 */
interface Delegate {
  findMany(args: any): Promise<any[]>;
}
interface OnlineKindDb {
  buyerPaymentRequest: Delegate;
  invoicePayment: Delegate;
}

const SETTLED_CARD = { status: "SETTLED", kind: "CARD" } as const;

/** Which of these payment groups a settled CARD request produced. One indexed read, none when no row has a group. */
export async function onlinePaymentGroups(
  db: Pick<OnlineKindDb, "buyerPaymentRequest">,
  groupIds: ReadonlyArray<string | null | undefined>,
): Promise<Set<string>> {
  const ids = [...new Set(groupIds.filter((g): g is string => !!g))];
  if (!ids.length) return new Set();
  const rows = await db.buyerPaymentRequest.findMany({
    where: { paymentGroupId: { in: ids }, ...SETTLED_CARD },
    select: { paymentGroupId: true },
  });
  return new Set(rows.map((r) => r.paymentGroupId as string));
}

/** What a customer's settled CARD requests wrote: the payment groups, and the PaymentIntents a kept-whole advance refers to. */
export async function settledCardMarksOf(
  db: Pick<OnlineKindDb, "buyerPaymentRequest">,
  customerId: string,
): Promise<{ groupIds: string[]; paymentIds: string[] }> {
  const rows = await db.buyerPaymentRequest.findMany({
    where: { customerId, ...SETTLED_CARD },
    select: { paymentGroupId: true, providerPaymentId: true },
  });
  const of = (k: "paymentGroupId" | "providerPaymentId") => rows.flatMap((r) => r[k] ?? []);
  return { groupIds: of("paymentGroupId"), paymentIds: of("providerPaymentId") };
}

/** Which of these advances came from a settled CARD request. */
export async function onlineAdvanceIds(
  db: OnlineKindDb,
  advances: ReadonlyArray<{
    id: string;
    customerId: string;
    sourcePaymentId?: string | null;
    reference?: string | null;
  }>,
): Promise<Set<string>> {
  const sourced = advances.filter((a) => a.sourcePaymentId);
  const sources = sourced.length
    ? await db.invoicePayment.findMany({
        where: { id: { in: sourced.map((a) => a.sourcePaymentId) } },
        select: { id: true, paymentGroupId: true },
      })
    : [];
  const groupOf = new Map(sources.map((s) => [s.id as string, s.paymentGroupId as string | null]));
  const onlineGroups = await onlinePaymentGroups(db, [...groupOf.values()]);

  const bare = advances.filter((a) => !a.sourcePaymentId && a.reference);
  const byRef = bare.length
    ? await db.buyerPaymentRequest.findMany({
        where: {
          providerPaymentId: { in: bare.map((a) => a.reference) },
          customerId: { in: [...new Set(bare.map((a) => a.customerId))] },
          ...SETTLED_CARD,
        },
        select: { providerPaymentId: true, customerId: true },
      })
    : [];
  // The reference is free text staff can type: it counts only for the customer whose request carried that PaymentIntent.
  const onlineRefs = new Set(byRef.map((r) => `${r.customerId}|${r.providerPaymentId}`));

  return new Set(
    advances
      .filter((a) =>
        a.sourcePaymentId
          ? onlineGroups.has(groupOf.get(a.sourcePaymentId) ?? "")
          : onlineRefs.has(`${a.customerId}|${a.reference}`),
      )
      .map((a) => a.id),
  );
}
