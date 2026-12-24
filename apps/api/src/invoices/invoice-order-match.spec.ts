import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  OUT_OF_STEP_EDIT_COPY,
  assertInvoicesInStep,
  editCopyFor,
  isOutOfStepRefusal,
  judgeOrderInvoiceReach,
  pickOutOfStepInvoice,
} from "./invoice-order-match";

/**
 * B1659 A-20 (decision O2 AMENDED): the four reach answers of the ONE rule, on the shapes the panel named. Pure: the
 * invoices are the order's live invoices (oldest first), `live` the order's live lines, `held` the lines before the write.
 */
const line = (id: string, qty: number, invoicedQty: number, name = `Product ${id}`) => ({
  id,
  qty,
  invoicedQty,
  name,
});
const item = (orderItemId: string | null, qty: number, extra: Record<string, unknown> = {}) => ({
  orderItemId,
  productId: "p-1",
  systemKind: null,
  description: "Product",
  qty,
  ...extra,
});

describe("judgeOrderInvoiceReach (B1659 A-20: orderInvoiceReach answers)", () => {
  const live = [{ name: "Product a" }, { name: "Product b" }, { name: "Custom tray" }];

  it("no live invoice: NO_INVOICE", () => {
    expect(judgeOrderInvoiceReach([], live, [line("a", 10, 0)])).toEqual({ reach: "NO_INVOICE" });
  });

  it("clean and fully invoiced: REACHES (the in-place restatement rebuilds it)", () => {
    const inv = [{ id: "i1", items: [item("a", 10), item("b", 5)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10), line("b", 5, 5)])).toEqual({
      reach: "REACHES",
    });
  });

  it("clean and part invoiced (a 6-of-10 partial, all linked): PART_IN_STEP", () => {
    const inv = [{ id: "i1", items: [item("a", 6)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "PART_IN_STEP",
    });
  });

  it("part invoiced with an unlinked product line: OUT_OF_STEP UNLINKED_LINE (the prod shape)", () => {
    const inv = [{ id: "i1", items: [item("a", 6), item(null, 4)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("an unlinked product-less line named like a live custom line is an order line (F1)", () => {
    const custom = item(null, 1, { productId: null, description: "Custom tray" });
    const inv = [{ id: "i1", items: [item("a", 6), custom] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("K-2 a fully invoiced DRAFT whose only unlinked line is a hand-added fee REACHES (quick-1430)", () => {
    const fee = item(null, 1, { productId: null, description: "Delivery fee" });
    const inv = [{ id: "i1", status: InvoiceStatus.DRAFT, items: [item("a", 10), fee] }];
    const lines = [{ ...line("a", 10, 10), productId: "p-1", status: "CONFIRMED" }];
    // Wrong value on master: { reach: "OUT_OF_STEP", invoiceId: "i1", reason: "UNLINKED_LINE" }.
    expect(judgeOrderInvoiceReach(inv, lines, [line("a", 10, 10)])).toEqual({ reach: "REACHES" });
  });

  it("a hand-added fee line on a SENT invoice with skip false: OUT_OF_STEP (the writer bails; stays loud)", () => {
    const fee = item(null, 1, { productId: null, description: "Delivery fee" });
    const inv = [{ id: "i1", status: InvoiceStatus.SENT, items: [item("a", 10), fee] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("but a fee line on a part-billed order is no order line: PART_IN_STEP (A-5 guard)", () => {
    const fee = item(null, 1, { productId: null, description: "Delivery fee" });
    const inv = [{ id: "i1", items: [item("a", 6), fee] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6)]).reach).toBe("PART_IN_STEP");
  });

  it("one order line billed by two invoices: OUT_OF_STEP SHARED_LINE", () => {
    const inv = [
      { id: "i1", items: [item("a", 3)] },
      { id: "i2", items: [item("a", 3)] },
    ];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i2",
      reason: "SHARED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("a held line whose linked billed qty differs from its invoicedQty: OUT_OF_STEP COUNT_MISMATCH", () => {
    const inv = [{ id: "i1", items: [item("a", 4)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "COUNT_MISMATCH",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });
});

describe("judgeOrderInvoiceReach: the refusal's next step (B1659 lens-1636, N-4)", () => {
  const live = [{ name: "Product a" }, { name: "Custom tray" }];
  const draft = (id: string, items: ReturnType<typeof item>[]) => ({
    id,
    status: InvoiceStatus.DRAFT,
    items,
  });
  const sent = (id: string, items: ReturnType<typeof item>[]) => ({
    id,
    status: InvoiceStatus.SENT,
    items,
  });
  const orderLike = item(null, 1, { productId: null, description: "Custom tray" });
  const fee = item(null, 1, { productId: null, description: "Delivery fee" });
  const step = (a: ReturnType<typeof judgeOrderInvoiceReach>) => [
    a.reason,
    a.invoiceId,
    a.nextStep,
  ];

  it("an order-like unlinked line on a DRAFT: UPDATE_FROM_ORDER", () => {
    const inv = [draft("d1", [item("a", 10), orderLike])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "d1",
      "UPDATE_FROM_ORDER",
    ]);
  });

  it("the same line on a SENT invoice: CHANGE_INVOICE", () => {
    const inv = [sent("s1", [item("a", 10), orderLike])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "s1",
      "CHANGE_INVOICE",
    ]);
  });

  it("a hand-added fee line on a DRAFT whose guards fail (the writer bails on it): CHANGE_INVOICE", () => {
    const inv = [draft("d1", [item("a", 10), fee])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "d1",
      "CHANGE_INVOICE",
    ]);
  });

  it("an unlinked line named like only a CANCELLED order line is not order-like: CHANGE_INVOICE (N-4, one order-like test)", () => {
    const liveWithCancelled = [
      { name: "Product a" },
      { name: "Old tray", status: "CANCELLED", invoicedQty: 2 },
    ];
    const cancelledName = item(null, 1, { productId: null, description: "Old tray" });
    const inv = [draft("d1", [item("a", 10), cancelledName])];
    expect(step(judgeOrderInvoiceReach(inv, liveWithCancelled, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "d1",
      "CHANGE_INVOICE",
    ]);
  });

  it("SHARED_LINE is always CHANGE_INVOICE, whatever the statuses", () => {
    const inv = [draft("d1", [item("a", 3)]), draft("d2", [item("a", 3)])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6)]))).toEqual([
      "SHARED_LINE",
      "d2",
      "CHANGE_INVOICE",
    ]);
  });

  it("COUNT_MISMATCH with a DRAFT names the oldest live DRAFT: UPDATE_FROM_ORDER; with only SENT invoices: CHANGE_INVOICE", () => {
    const held = [line("a", 10, 6), line("b", 5, 0)];
    const withDraft = [sent("s1", [item("a", 4)]), draft("d1", [])];
    expect(step(judgeOrderInvoiceReach(withDraft, live, held))).toEqual([
      "COUNT_MISMATCH",
      "d1",
      "UPDATE_FROM_ORDER",
    ]);
    expect(step(judgeOrderInvoiceReach([sent("s1", [item("a", 4)])], live, held))).toEqual([
      "COUNT_MISMATCH",
      "s1",
      "CHANGE_INVOICE",
    ]);
  });

  it("an answer that is not a refusal carries no next step", () => {
    const inv = [draft("d1", [item("a", 10)])];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)])).toEqual({ reach: "REACHES" });
  });

  it("the staff words follow the step; driver and buyer words never change", () => {
    expect(editCopyFor("OPERATOR", "CHANGE_INVOICE")).toBe(
      "Not saved. Changes to this order can't reach its invoices. Make the change on the invoice itself.",
    );
    expect(editCopyFor("OPERATOR", "UPDATE_FROM_ORDER")).toBe(OUT_OF_STEP_EDIT_COPY.staff);
    expect(editCopyFor("DRIVER", "CHANGE_INVOICE")).toBe(OUT_OF_STEP_EDIT_COPY.driver);
    expect(editCopyFor("CUSTOMER", "CHANGE_INVOICE")).toBe(OUT_OF_STEP_EDIT_COPY.buyer);
  });
});

describe("B1659 box 3: the edit refusal in the words of whoever made the edit", () => {
  it("driver, buyer and staff each get their own text", () => {
    expect(editCopyFor("DRIVER")).toBe(
      "This change can't be saved from the route. Ask the office to update this order. Your stop isn't affected.",
    );
    expect(editCopyFor("DRIVER")).not.toMatch(/The office will update this order/);
    expect(editCopyFor("CUSTOMER")).toBe(
      "We couldn't change this order. Contact your supplier to update it.",
    );
    expect(editCopyFor("OPERATOR")).toBe(OUT_OF_STEP_EDIT_COPY.staff);
    expect(editCopyFor("TENANT_ADMIN")).toBe(
      "Not saved. This order's invoice doesn't match its items, so this change can't reach it. Open the invoice and update it from the order, then save again.",
    );
  });
});

describe("assertInvoicesInStep, rule issue (hand-over and Send gate)", () => {
  // judgeOrderForIssue reads the one order with its lines and live invoices; `broken` adds an invoice line that points at
  // a line the order does not have (BROKEN_LINK, a high finding).
  const row = (broken: boolean) => ({
    id: "o-1",
    status: "OUT_FOR_DELIVERY",
    lineItems: [
      {
        id: "a",
        name: "Product a",
        productId: "p-1",
        qty: 10,
        deliveredQty: 0,
        invoicedQty: 6,
        subtotal: "100.00",
        invoiceItems: [{ orderItemId: "a", qty: 6, subtotal: "60.00" }],
      },
    ],
    invoices: [
      {
        id: "inv-sent",
        status: InvoiceStatus.SENT,
        items: [item("a", 6, { id: "i1", subtotal: "60.00" })],
      },
      {
        id: "inv-draft",
        status: InvoiceStatus.DRAFT,
        items: broken ? [item("gone", 1, { id: "i2", subtotal: "10.00" })] : [],
      },
    ],
  });
  const db = (broken: boolean) => ({
    order: {
      findMany: jest.fn().mockResolvedValue([row(broken)]),
      findUnique: jest.fn().mockResolvedValue(row(broken)), // W-2667: not delivered, a sent sibling: no held draft
    },
    invoice: {
      findMany: jest.fn().mockImplementation(({ where }: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          [
            {
              id: "inv-sent",
              status: InvoiceStatus.SENT,
              createdAt: new Date("2026-12-01"),
              invoiceNumber: "INV-1",
            },
            {
              id: "inv-draft",
              status: InvoiceStatus.DRAFT,
              createdAt: new Date("2026-12-02"),
              invoiceNumber: "INV-2",
            },
          ].filter((i) => !where.id || where.id.in.includes(i.id)),
        ),
      ),
    },
  });
  const issue = { rule: "issue", tenantId: "t-1", message: "msg" } as const;

  it("a high finding refuses with ORDER_INVOICES_NEED_REVIEW and names the invoice at fault (the DRAFT that holds the broken line)", async () => {
    const err = await assertInvoicesInStep(db(true), "o-1", issue).catch((e: unknown) => e);
    expect(isOutOfStepRefusal(err)).toBe(true);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "ORDER_INVOICES_NEED_REVIEW",
      message: "msg",
      invoiceId: "inv-draft",
      reason: "BROKEN_LINK",
    });
  });

  it("an order in step passes (guard)", async () => {
    await expect(assertInvoicesInStep(db(false), "o-1", issue)).resolves.toBeUndefined();
  });

  it("the read carries the explicit tenantId (never the ambient one)", async () => {
    const d = db(true);
    await assertInvoicesInStep(d, "o-1", issue).catch(() => undefined);
    expect(d.order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: "t-1", id: "o-1" }) }),
    );
  });
});

describe("pickOutOfStepInvoice (chair ruling 07:3xZ, widened by lens-0710: which invoice the in-step 409 names)", () => {
  const rows = [
    {
      id: "sent-old",
      status: InvoiceStatus.SENT,
      createdAt: new Date("2026-12-02"),
      invoiceNumber: "INV-9",
    },
    {
      id: "sent-new",
      status: InvoiceStatus.SENT,
      createdAt: new Date("2026-12-06"),
      invoiceNumber: "INV-3",
    },
    {
      id: "sent-new-b",
      status: InvoiceStatus.SENT,
      createdAt: new Date("2026-12-06"),
      invoiceNumber: "INV-10",
    },
    {
      id: "d-old",
      status: InvoiceStatus.DRAFT,
      createdAt: new Date("2026-12-02"),
      invoiceNumber: "INV-4",
    },
    {
      id: "d-new",
      status: InvoiceStatus.DRAFT,
      createdAt: new Date("2026-12-03"),
      invoiceNumber: "INV-5",
    },
  ];
  const db = () => ({
    invoice: {
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where: { id?: { in: string[] } } }) =>
          Promise.resolve(rows.filter((r) => where.id.in.includes(r.id))),
        ),
    },
  });
  const pick = (ids: string[]) => pickOutOfStepInvoice(db(), "t-1", ids);

  it("a DRAFT first, however old; of several DRAFTs the newest", async () => {
    expect(await pick(["sent-new", "d-old"])).toBe("d-old");
    expect(await pick(["d-old", "d-new", "sent-new"])).toBe("d-new");
  });

  it("no DRAFT: the newest by createdAt, then the higher invoiceNumber as text", async () => {
    expect(await pick(["sent-old", "sent-new"])).toBe("sent-new");
    expect(await pick(["sent-new", "sent-new-b"])).toBe("sent-new"); // "INV-3" sorts after "INV-10" as text
  });

  it("no candidate: nothing to name, and no read", async () => {
    const d = db();
    expect(await pickOutOfStepInvoice(d, "t-1", [])).toBeUndefined();
    expect(d.invoice.findMany).not.toHaveBeenCalled();
  });

  it("the read carries the tenantId", async () => {
    const d = db();
    await pickOutOfStepInvoice(d, "t-1", ["d-old"]);
    expect(d.invoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: "t-1" }) }),
    );
  });
});
