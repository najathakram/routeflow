import {
  ACTION_TOAST_MS,
  addedLineQty,
  dismissOrderCreatedToast,
  orderCreatedToast,
  posFinishToast,
  showOrderCreatedToast,
} from "./order-created-toast";
import { wasCreatedHere } from "@/lib/order-created-echo";

describe("orderCreatedToast", () => {
  const created = { id: "ord-123456789", orderNumber: "ORD-00042" };

  it("create: 'Order created' with a View order action that navigates to the new order", () => {
    const onViewOrder = jest.fn();
    const t = orderCreatedToast({ asDraft: false, created, onViewOrder });
    expect(t.title).toBe("Order created");
    expect(t.variant).toBe("success");
    expect(t.action?.label).toBe("View order");
    t.action?.onClick();
    expect(onViewOrder).toHaveBeenCalledWith("ord-123456789");
  });

  it("draft: 'Order saved as draft' with the same action", () => {
    const onViewOrder = jest.fn();
    const t = orderCreatedToast({ asDraft: true, created, onViewOrder });
    expect(t.title).toBe("Order saved as draft");
    expect(t.action?.label).toBe("View order");
    t.action?.onClick();
    expect(onViewOrder).toHaveBeenCalledWith("ord-123456789");
  });

  it("merge: names the merged order and offers 'View merged order' to that order's id", () => {
    const onViewOrder = jest.fn();
    const t = orderCreatedToast({ mergeChoice: "merge", asDraft: false, created, onViewOrder });
    expect(t.title).toBe("Merged into order ORD-00042");
    expect(t.action?.label).toBe("View merged order");
    t.action?.onClick();
    expect(onViewOrder).toHaveBeenCalledWith("ord-123456789");
  });

  it.each([
    [[{ name: "Cola", unitPrice: 10 }], "The price of Cola stayed $10.00"],
    [
      [
        { name: "Cola", unitPrice: 10 },
        { name: "Peach", unitPrice: 4.5 },
      ],
      "The price of Cola stayed $10.00 and of Peach $4.50",
    ],
  ])(
    "W-3487: a price that stayed because of credit is said once, after the save",
    (stayed, says) => {
      const merged = { ...created, total: 135, pricesStayed: stayed };
      expect(orderCreatedToast({ mergeChoice: "merge", created: merged }).description).toBe(
        `new total $135.00. ${says}, because credit was already given on that invoice.`,
      );
    },
  );

  it("W-3487: POS mode's own message says it too, and nothing else when no price stayed", () => {
    const stayed = { ...created, pricesStayed: [{ name: "Cola", unitPrice: 10 }] };
    expect(posFinishToast(stayed).description).toBe(
      "The price of Cola stayed $10.00, because credit was already given on that invoice.",
    );
    const onViewOrder = jest.fn();
    const plain = posFinishToast(created, onViewOrder);
    expect(plain).toMatchObject({ description: undefined, duration: ACTION_TOAST_MS });
    plain.action?.onClick();
    expect(onViewOrder).toHaveBeenCalledWith("ord-123456789");
  });

  it("merge without an order number falls back to a short id", () => {
    const t = orderCreatedToast({
      mergeChoice: "merge",
      asDraft: false,
      created: { id: "abcdef123456" },
    });
    expect(t.title).toBe("Merged into order #abcdef");
  });

  it("F28: with an action the toast stays until dismissed (not 8 s); without one it keeps the default", () => {
    const withAction = orderCreatedToast({ asDraft: false, created, onViewOrder: jest.fn() });
    expect(withAction.duration).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(orderCreatedToast({ asDraft: false, created }).duration).toBeUndefined();
  });

  it("no action without a handler or without a created id — never a dead button", () => {
    expect(orderCreatedToast({ asDraft: false, created }).action).toBeUndefined();
    expect(
      orderCreatedToast({ asDraft: false, created: {}, onViewOrder: jest.fn() }).action,
    ).toBeUndefined();
    expect(orderCreatedToast({ asDraft: false, onViewOrder: jest.fn() }).action).toBeUndefined();
  });

  it("F17: building the toast records the order as this tab's own, for the realtime echo", () => {
    orderCreatedToast({
      asDraft: false,
      created: { id: "o9", orderNumber: "ORD-9" },
      onViewOrder: jest.fn(),
    });
    expect(wasCreatedHere("ORD-9")).toBe(true);
    expect(wasCreatedHere("ORD-10")).toBe(false);
  });
  it("row 604 S6: a new order-created toast replaces the previous one instead of stacking", () => {
    let n = 0;
    const api = { toast: jest.fn(() => `t${++n}`), dismiss: jest.fn() };
    showOrderCreatedToast(api, { asDraft: false, created: { id: "o1", orderNumber: "ORD-1" } });
    expect(api.dismiss).not.toHaveBeenCalled();
    showOrderCreatedToast(api, { asDraft: false, created: { id: "o2", orderNumber: "ORD-2" } });
    expect(api.dismiss).toHaveBeenCalledTimes(1);
    expect(api.dismiss).toHaveBeenCalledWith("t1");
    expect(api.toast).toHaveBeenCalledTimes(2);
    // the echo dedupe still runs for every order
    expect(wasCreatedHere("ORD-1")).toBe(true);
    expect(wasCreatedHere("ORD-2")).toBe(true);
  });

  describe("F39: leaving the orders list takes the toast down", () => {
    it("dismisses the toast that is up, once", () => {
      const api = { toast: jest.fn(() => "t-leave"), dismiss: jest.fn() };
      showOrderCreatedToast(api, { asDraft: false, created: { id: "o3", orderNumber: "ORD-3" } });
      api.dismiss.mockClear(); // drop the replace of an earlier test's toast
      dismissOrderCreatedToast(api);
      expect(api.dismiss).toHaveBeenCalledTimes(1);
      expect(api.dismiss).toHaveBeenCalledWith("t-leave");
      dismissOrderCreatedToast(api); // leaving again: nothing left to take down
      expect(api.dismiss).toHaveBeenCalledTimes(1);
    });

    it("the next order's toast does not try to replace one already taken down", () => {
      const api = { toast: jest.fn(() => "t-a"), dismiss: jest.fn() };
      showOrderCreatedToast(api, { asDraft: false, created: { id: "o4", orderNumber: "ORD-4" } });
      dismissOrderCreatedToast(api);
      api.dismiss.mockClear();
      showOrderCreatedToast(api, { asDraft: false, created: { id: "o5", orderNumber: "ORD-5" } });
      expect(api.dismiss).not.toHaveBeenCalled();
    });

    it("with no toast up it does nothing", () => {
      const api = { toast: jest.fn(() => "t-b"), dismiss: jest.fn() };
      showOrderCreatedToast(api, { asDraft: false, created: { id: "o6", orderNumber: "ORD-6" } });
      dismissOrderCreatedToast(api);
      const other = { dismiss: jest.fn() };
      dismissOrderCreatedToast(other);
      expect(other.dismiss).not.toHaveBeenCalled();
    });
  });
});

describe("N01: the merged toast says what the merge added and the order's new total", () => {
  const created = { id: "ord-16", orderNumber: "ORD-00016", total: 131.94 };

  it("names the added lines and the total FROM THE RESPONSE (never recomputed)", () => {
    const t = orderCreatedToast({
      mergeChoice: "merge",
      created,
      addedLines: [
        { name: "Corn Chips", qty: "3 cases" },
        { name: "Iced Tea", qty: "2" },
      ],
    });
    expect(t.title).toBe("Merged into order ORD-00016");
    expect(t.description).toBe("+3 cases Corn Chips, +2 Iced Tea · new total $131.94");
  });

  it("a response total that arrives as a string (Decimal) is shown as returned", () => {
    const t = orderCreatedToast({
      mergeChoice: "merge",
      created: { ...created, total: "131.9" as unknown as number },
      addedLines: [{ name: "Corn Chips", qty: "3 cases" }],
    });
    expect(t.description).toBe("+3 cases Corn Chips · new total $131.90");
  });

  it("with no total in the response it still names the lines, and states no total", () => {
    const t = orderCreatedToast({
      mergeChoice: "merge",
      created: { id: "ord-16", orderNumber: "ORD-00016" },
      addedLines: [{ name: "Corn Chips", qty: "3 cases" }],
    });
    expect(t.description).toBe("+3 cases Corn Chips");
  });

  it("a long merge lists the first three lines and counts the rest", () => {
    const t = orderCreatedToast({
      mergeChoice: "merge",
      created,
      addedLines: ["A", "B", "C", "D", "E"].map((name) => ({ name, qty: "1" })),
    });
    expect(t.description).toBe("+1 A, +1 B, +1 C, +2 more · new total $131.94");
  });

  it("keeps the persistent duration and the View merged order action", () => {
    const onViewOrder = jest.fn();
    const t = orderCreatedToast({
      mergeChoice: "merge",
      created,
      onViewOrder,
      addedLines: [{ name: "Corn Chips", qty: "3 cases" }],
    });
    expect(t.action?.label).toBe("View merged order");
    expect(t.duration).toBe(ACTION_TOAST_MS);
  });

  it("a plain create or draft toast gets no description", () => {
    const t = orderCreatedToast({ created, addedLines: [{ name: "Corn Chips", qty: "3" }] });
    expect(t.description).toBeUndefined();
  });

  it("describes a submitted line in its own unit words", () => {
    expect(addedLineQty({ qty: 5 })).toBe("5");
    expect(addedLineQty({ qty: 30, unitsPerBox: 12, boxes: 2, pieces: 6 })).toBe("2 boxes + 6 pcs");
    expect(addedLineQty({ qty: 12, unitsPerBox: 12, boxes: 1, pieces: 0 })).toBe("1 box");
    expect(addedLineQty({ qty: 4, unitLabel: "tray" })).toBe("4 tray");
    expect(addedLineQty({ qty: 24, unitsPerBox: 12, boxes: 2, pieces: 0, packLabel: "Case" })).toBe(
      "2 cases",
    );
  });
});
