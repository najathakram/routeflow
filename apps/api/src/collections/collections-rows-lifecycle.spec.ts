/**
 * W-2358 guard: every collections-rows helper refuses a missing or empty id BEFORE any write. Prisma drops an `undefined`
 * where-key, so `updateMany({ where: { customerId: undefined } })` would match every row of the tenant; an empty string
 * or a `[undefined]` / `[""]` list is the same hazard one step later. An empty list is a legitimate no-op and touches
 * nothing. A null tenant is the tenantless (super admin) transaction and is allowed where the signature says so.
 */
import {
  COLLECTIONS_DELETE_SITES,
  detachCollectionsRowsOfCustomersInvoices,
  detachInvoiceCollectionsRows,
  detachTenantCollectionsRows,
  moveCustomerCollectionsRows,
  removeCustomerCollectionsRows,
} from "./collections-rows-lifecycle";

/** A transaction client that records every property read: a call that reaches any table or raw query is counted. */
function recordingTx() {
  const touched: string[] = [];
  const tx = new Proxy(
    {},
    {
      get(_t, prop) {
        touched.push(String(prop));
        return new Proxy(() => undefined, { get: () => () => Promise.resolve({ count: 0 }) });
      },
    },
  );
  return { tx: tx as never, touched };
}

const BAD_ID: Array<[string, unknown]> = [
  ["undefined", undefined],
  ["an empty string", ""],
];
const BAD_LIST: Array<[string, unknown]> = [
  ["undefined", undefined],
  ["an empty string", ""],
  ["[undefined]", [undefined]],
  ['[""]', [""]],
  ["a list with one good id and one empty", ["c-1", ""]],
];

describe("W-2358: collections-rows helpers refuse a missing id before any write", () => {
  describe("moveCustomerCollectionsRows", () => {
    it.each([
      ...BAD_ID.map(([n, v]) => [`tenantId ${n}`, [v, "from", "to"]] as const),
      ...BAD_ID.map(([n, v]) => [`fromId ${n}`, ["t-1", v, "to"]] as const),
      ...BAD_ID.map(([n, v]) => [`toId ${n}`, ["t-1", "from", v]] as const),
      ["fromId equal to toId", ["t-1", "same", "same"]] as const,
    ])("rejects %s with zero tx calls", async (_n, args) => {
      const { tx, touched } = recordingTx();
      await expect(
        (moveCustomerCollectionsRows as (...a: unknown[]) => Promise<void>)(tx, ...args),
      ).rejects.toThrow();
      expect(touched).toEqual([]);
    });
  });

  describe.each([
    ["removeCustomerCollectionsRows", removeCustomerCollectionsRows],
    ["detachInvoiceCollectionsRows", detachInvoiceCollectionsRows],
  ] as const)("%s", (_name, fn) => {
    const call = fn as (...a: unknown[]) => Promise<void>;
    it.each(BAD_ID.map(([n, v]) => [n, v] as const))("rejects tenantId %s", async (_n, v) => {
      const { tx, touched } = recordingTx();
      await expect(call(tx, v, ["id-1"])).rejects.toThrow();
      expect(touched).toEqual([]);
    });
    it.each(BAD_LIST)("rejects ids %s with zero tx calls", async (_n, ids) => {
      const { tx, touched } = recordingTx();
      await expect(call(tx, "t-1", ids)).rejects.toThrow();
      await expect(call(tx, null, ids)).rejects.toThrow();
      expect(touched).toEqual([]);
    });
    it("resolves an empty list with zero tx calls, for a tenant and for the tenantless tx", async () => {
      const { tx, touched } = recordingTx();
      await expect(call(tx, "t-1", [])).resolves.toBeUndefined();
      await expect(call(tx, null, [])).resolves.toBeUndefined();
      expect(touched).toEqual([]);
    });
  });

  describe("detachCollectionsRowsOfCustomersInvoices", () => {
    const call = detachCollectionsRowsOfCustomersInvoices as (...a: unknown[]) => Promise<void>;
    it.each(BAD_ID.map(([n, v]) => [n, v] as const))("rejects tenantId %s", async (_n, v) => {
      const { tx, touched } = recordingTx();
      await expect(call(tx, v, ["c-1"], [])).rejects.toThrow();
      expect(touched).toEqual([]);
    });
    it.each(BAD_LIST)("rejects customer ids %s with zero tx calls", async (_n, ids) => {
      const { tx, touched } = recordingTx();
      await expect(call(tx, "t-1", ids, ["SENT"])).rejects.toThrow();
      await expect(call(tx, null, ids, ["SENT"])).rejects.toThrow();
      expect(touched).toEqual([]);
    });
    it("rejects a status list that is not a list", async () => {
      const { tx, touched } = recordingTx();
      await expect(call(tx, "t-1", ["c-1"], undefined)).rejects.toThrow();
      expect(touched).toEqual([]);
    });
    it("resolves an empty customer list with zero tx calls", async () => {
      const { tx, touched } = recordingTx();
      await expect(call(tx, "t-1", [], ["SENT"])).resolves.toBeUndefined();
      await expect(call(tx, null, [], ["SENT"])).resolves.toBeUndefined();
      expect(touched).toEqual([]);
    });
  });

  describe("detachTenantCollectionsRows", () => {
    it.each(BAD_ID.map(([n, v]) => [n, v] as const))("rejects tenantId %s", async (_n, v) => {
      const { tx, touched } = recordingTx();
      await expect(
        (detachTenantCollectionsRows as (...a: unknown[]) => Promise<unknown>)(tx, v),
      ).rejects.toThrow();
      expect(touched).toEqual([]);
    });
    it("rejects null: the wipe has no tenantless mode", async () => {
      const { tx, touched } = recordingTx();
      await expect(
        (detachTenantCollectionsRows as (...a: unknown[]) => Promise<unknown>)(tx, null),
      ).rejects.toThrow();
      expect(touched).toEqual([]);
    });
  });
});

describe("W-2358: what the helpers write", () => {
  function tx() {
    const order: string[] = [];
    const step = (name: string, count = 0) =>
      jest.fn(async (args: unknown) => {
        order.push(name);
        return { count, args };
      });
    return {
      order,
      client: {
        collectionEntry: {
          updateMany: step("entry.updateMany", 3),
          deleteMany: step("entry.deleteMany"),
        },
        invoiceFollowUpState: { deleteMany: step("invoiceState.deleteMany", 2) },
        customerCollectionState: { deleteMany: step("customerState.deleteMany") },
        $executeRaw: jest.fn(async () => {
          order.push("raw.update");
          return 0;
        }),
      },
    };
  }

  it("detach: entries lose their invoice first, then the invoice follow-up state goes", async () => {
    const t = tx();
    await detachInvoiceCollectionsRows(t.client as never, "t-1", ["inv-1"]);
    expect(t.order).toEqual(["entry.updateMany", "invoiceState.deleteMany"]);
    expect(t.client.collectionEntry.updateMany).toHaveBeenCalledWith({
      where: { invoiceId: { in: ["inv-1"] }, tenantId: "t-1" },
      data: { invoiceId: null },
    });
  });

  it("remove: the stray re-point (raw SQL) comes first, then entries and customer state go", async () => {
    const t = tx();
    await removeCustomerCollectionsRows(t.client as never, "t-1", ["c-1", "c-2"]);
    expect(t.order).toEqual(["raw.update", "entry.deleteMany", "customerState.deleteMany"]);
  });

  it("the tenant wipe detaches by tenant and returns both counts", async () => {
    const t = tx();
    await expect(detachTenantCollectionsRows(t.client as never, "t-1")).resolves.toEqual({
      entries: 3,
      followUpStates: 2,
    });
    expect(t.client.collectionEntry.updateMany).toHaveBeenCalledWith({
      where: { tenantId: "t-1", invoiceId: { not: null } },
      data: { invoiceId: null },
    });
    expect(t.client.invoiceFollowUpState.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: "t-1" },
    });
  });

  it("COLLECTIONS_DELETE_SITES names the five delete files and the helpers each must call", () => {
    expect(Object.keys(COLLECTIONS_DELETE_SITES).sort()).toEqual([
      "src/customers/customer-delete-preflight.ts",
      "src/customers/customers.service.ts",
      "src/invoices/invoices.service.ts",
      "src/orders/order-invoice-delete.ts",
      "src/system-config/settings.controller.ts",
    ]);
  });
});
