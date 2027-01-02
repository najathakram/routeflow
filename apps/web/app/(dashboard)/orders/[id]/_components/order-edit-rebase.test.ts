/**
 * Row 372 MF3: after Reload an untouched line another writer changed must NOT be re-sent with the editor's stale
 * qty (it silently reverted them). The edit is judged against the lines captured at edit-open; Reload rebases.
 * Uses the page's own buildItemUpdates / buildEditItemFromLine, so the pin is on the real diff, not a copy.
 */
import {
  buildEditItemFromLine,
  buildItemUpdates,
  editLineSubtotal,
  type EditItemState,
} from "./order-line-edit";
import { rebaseEditItems, rebaseOnReload, rebasePendingDeletes } from "./order-edit-rebase";
import type { OrderItem } from "@/lib/api/orders";

const line = (id: string, qty: number, extra: Partial<OrderItem> = {}): OrderItem =>
  ({
    id,
    productId: `p-${id}`,
    product: { id: `p-${id}`, name: `Item ${id}`, unit: "Each", unitsPerBox: 1 },
    qty,
    unitPrice: 10,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    status: "PENDING",
    ...extra,
  }) as OrderItem;

const deps = { seed: buildEditItemFromLine };
const seedAll = (ls: OrderItem[]) => ls.map(buildEditItemFromLine);

describe("order edit rebase (row 372 MF3)", () => {
  const base = [line("a", 5), line("b", 3)];

  it("the old diff (editItems vs the REFRESHED lines) reverts another writer's change to an untouched line", () => {
    const edits = seedAll(base);
    edits[1] = { ...edits[1], qty: 4 }; // the user changed b only
    const fresh = [line("a", 9), line("b", 3)]; // someone else raised a to 9
    const reverts = buildItemUpdates(edits, fresh).filter((u) => u.id === "a");
    expect(reverts).toHaveLength(1); // the defect: a is re-sent at qty 5
  });

  it("diffed against the edit-open lines, an untouched line sends nothing", () => {
    const edits = seedAll(base);
    edits[1] = { ...edits[1], qty: 4 };
    expect(buildItemUpdates(edits, base).map((u) => u.id)).toEqual(["b"]);
  });

  it("Reload: untouched lines refresh from the server, the touched line keeps the edit, new server lines appear", () => {
    const edits = seedAll(base);
    edits[1] = { ...edits[1], qty: 4 };
    const fresh = [line("a", 9), line("b", 3), line("c", 2)];
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.dropped).toBe(0);
    expect(r.items.map((i) => [i.id, i.qty])).toEqual([
      ["a", 9],
      ["b", 4],
      ["c", 2],
    ]);
    // judged against the fresh lines (the new base): ONLY the user's own change is sent
    expect(buildItemUpdates(r.items, fresh)).toEqual([
      expect.objectContaining({ id: "b", qty: 4 }),
    ]);
  });

  it("per FIELD: the user's qty edit survives another writer's price change, and the price still refreshes", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], qty: 6 }; // the user changed a's qty only
    const fresh = [line("a", 5, { unitPrice: 12 }), line("b", 3)]; // someone else repriced a to 12
    const r = rebaseEditItems(edits, base, fresh, deps);
    const a = r.items.find((i) => i.id === "a")!;
    expect(a.qty).toBe(6); // the user's change
    expect(a.unitPrice).toBe(12); // the other writer's change is NOT reverted
    // the save sends only the user's qty change: the stale price is not re-sent
    const sent = buildItemUpdates(r.items, fresh).find((u) => u.id === "a")!;
    expect(sent).toMatchObject({ qty: 6 });
    expect(sent).not.toHaveProperty("unitPrice");
  });

  it("M1: another writer switched the line's UNIT: the user's qty is never mixed with the new unit", () => {
    const boxed = [line("a", 24, { unitsPerBox: 12, boxes: 2, pieces: 0 })];
    const edits = seedAll(boxed);
    edits[0] = { ...edits[0], qty: 36 }; // the user meant 36 pieces = 3 boxes
    const fresh = [
      line("a", 2, { unitLabel: "Case", unitsPerBox: 12, boxes: 2, pieces: 0, unitPrice: 18 }),
    ];
    const r = rebaseEditItems(edits, boxed, fresh, deps);
    expect(r.conflicts).toBe(1);
    const a = r.items[0];
    expect(a.unitLabel).toBe("Case");
    expect(a.qty).toBe(2); // the server's count of cases, NOT the user's 36
    // nothing is sent for it: the user must re-enter the change against the new unit
    expect(buildItemUpdates(r.items, fresh)).toEqual([]);
  });

  it("M1: another writer changed the pack size: the fresh row wins whole and is counted", () => {
    const boxed = [line("a", 24, { unitsPerBox: 12, boxes: 2, pieces: 0 })];
    const edits = seedAll(boxed);
    edits[0] = { ...edits[0], qty: 36 };
    const fresh = [line("a", 24, { unitsPerBox: 6, boxes: 4, pieces: 0 })];
    const r = rebaseEditItems(edits, boxed, fresh, deps);
    expect(r.conflicts).toBe(1);
    expect(r.items[0].unitsPerBox).toBe(6);
    expect(r.items[0].qty).toBe(deps.seed(fresh[0]).qty);
  });

  it("M1: the user substituted and nobody else touched the line: the user's row stands whole", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], substituteProductId: "p-sub", qty: 7 };
    const r = rebaseEditItems(edits, base, base, deps);
    expect(r.conflicts).toBe(0);
    expect(r.items[0]).toMatchObject({ id: "a", substituteProductId: "p-sub", qty: 7 });
  });

  it("M1b: the user substituted (same qty) while another writer changed the qty: the fresh row wins and is counted, nothing is re-sent", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], substituteProductId: "p-sub" }; // qty stays 5
    const fresh = [line("a", 9), line("b", 3)]; // the other writer raised a to 9
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.conflicts).toBe(1);
    expect(r.items[0].qty).toBe(9);
    expect(r.items[0].substituteProductId).toBeUndefined();
    expect(buildItemUpdates(r.items, fresh)).toEqual([]);
  });

  it("M1b: a unit change by the user and another writer's note edit on the line: no stale note is re-sent", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], unitLabel: "Case", qty: 2 };
    const fresh = [line("a", 5, { notes: "dock 4" }), line("b", 3)];
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.conflicts).toBe(1);
    expect(r.items[0].notes).toBe("dock 4");
    expect(buildItemUpdates(r.items, fresh)).toEqual([]);
  });

  it("M2: both sides changed the SAME field: the server's value stands and the line is counted (no silent overwrite)", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], qty: 7 }; // the user typed 7 on a stale 5
    const fresh = [line("a", 9), line("b", 3)]; // the other writer set 9
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.conflicts).toBe(1);
    expect(r.items[0].qty).toBe(9);
    expect(buildItemUpdates(r.items, fresh)).toEqual([]);
  });

  it("M2: the user's change to a DIFFERENT field than the other writer's is kept, and not counted", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], qty: 7 };
    const fresh = [line("a", 5, { unitPrice: 12 }), line("b", 3)];
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.conflicts).toBe(0);
    expect(r.items[0]).toMatchObject({ qty: 7, unitPrice: 12 });
  });

  it("M2: a note typed-and-erased ('' vs null) or padded with a space is NOT an edit, so it never overwrites theirs", () => {
    const withNullNote = [line("a", 5, { notes: null as never }), line("b", 3)];
    const edits = seedAll(withNullNote);
    edits[0] = { ...edits[0], notes: "" };
    const fresh = [line("a", 5, { notes: "dock 4" }), line("b", 3)];
    const r = rebaseEditItems(edits, withNullNote, fresh, deps);
    expect(r.conflicts).toBe(0);
    expect(r.items[0].notes).toBe("dock 4");
    const padded = [line("a", 5, { notes: "Leave at back" }), line("b", 3)];
    const e2 = seedAll(padded);
    e2[0] = { ...e2[0], notes: "Leave at back " };
    const r2 = rebaseEditItems(
      e2,
      padded,
      [line("a", 5, { notes: "Leave at dock 4" }), line("b", 3)],
      deps,
    );
    expect(r2.items[0].notes).toBe("Leave at dock 4");
  });

  it("M2: the user's picker flags survive a rebase of a line they changed", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], qty: 7, priceEdited: true };
    const fresh = [line("a", 5, { notes: "Back door" }), line("b", 3)];
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.items[0].priceEdited).toBe(true);
    // W-3965: over a colleague's price it is their price, and nobody here typed that
    const theirs = [line("a", 5, { unitPrice: 12 }), line("b", 3)];
    const over = rebaseEditItems(edits, base, theirs, deps).items[0];
    expect(over).toMatchObject({ qty: 7, unitPrice: 12, priceEdited: false });
  });

  it("W-3965: the same price typed again survives a colleague's count; over a colleague's price it doesn't", () => {
    const typed = (unitPrice: number, theirs: object) => {
      const edits = seedAll(base);
      edits[0] = { ...edits[0], unitPrice, priceEdited: true };
      return rebaseEditItems(edits, base, [line("a", 9, theirs), line("b", 3)], deps).items[0];
    };
    const was = seedAll(base)[0].unitPrice;
    expect(typed(was, {})).toMatchObject({ qty: 9, unitPrice: was, priceEdited: true });
    expect(typed(was, { unitPrice: 12.5 })).toMatchObject({ unitPrice: 12.5 });
    expect(typed(was, { unitPrice: 12.5 }).priceEdited).toBeFalsy();
    expect(typed(was + 1, { unitPrice: 12.5 }).priceEdited).toBe(false);
  });

  it("M2: a catalog-only change (unitCost) is not 'someone else changed the line'", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], qty: 7 };
    const r = rebaseEditItems(
      edits,
      base,
      [
        line("a", 5, {
          product: {
            id: "p-a",
            name: "Item a",
            unit: "Each",
            unitsPerBox: 1,
            averageCost: 3,
          } as never,
        }),
        line("b", 3),
      ],
      deps,
    );
    expect(r.conflicts).toBe(0);
    expect(r.items[0].qty).toBe(7);
  });

  it("picker-only flags (priceEdited false vs absent) are not an edit: the row refreshes", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], priceEdited: false, startOnDefaultUnit: false };
    const fresh = [line("a", 9), line("b", 3)];
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.conflicts).toBe(0);
    expect(r.items[0].qty).toBe(9);
  });

  it("a 'Not available' strike survives a conflict (it sends no qty)", () => {
    const boxed = [line("a", 24, { unitsPerBox: 12, boxes: 2, pieces: 0 })];
    const edits = seedAll(boxed);
    edits[0] = { ...edits[0], cancelled: true };
    const fresh = [line("a", 2, { unitLabel: "Case", unitsPerBox: 12, boxes: 2, pieces: 0 })];
    const r = rebaseEditItems(edits, boxed, fresh, deps);
    expect(r.conflicts).toBe(1);
    expect(r.items[0].cancelled).toBe(true);
  });

  it("a line CANCELLED at edit-open that another writer revived appears after Reload", () => {
    const wasCancelled = [line("a", 5, { status: "CANCELLED" }), line("b", 3)];
    const edits = seedAll([wasCancelled[1]]);
    const fresh = [line("a", 5), line("b", 3)];
    const r = rebaseEditItems(edits, wasCancelled, fresh, deps);
    expect(r.items.map((i) => i.id).sort()).toEqual(["a", "b"]);
  });

  it("a line another writer removed is dropped (an edit of it would 409 on every save), and counted", () => {
    const edits = seedAll(base);
    edits[0] = { ...edits[0], qty: 6 }; // the user touched a, which someone else then cancelled
    const fresh = [line("a", 5, { status: "CANCELLED" }), line("b", 3)];
    const r = rebaseEditItems(edits, base, fresh, deps);
    expect(r.items.map((i) => i.id)).toEqual(["b"]);
    expect(r.dropped).toBe(1);
  });

  it("a user-added (new) line survives the rebase untouched", () => {
    const added = {
      ...buildEditItemFromLine(line("n", 1)),
      isNew: true,
      id: "new-1",
    } as EditItemState;
    const r = rebaseEditItems([...seedAll(base), added], base, base, deps);
    expect(r.items.map((i) => i.id)).toEqual(["a", "b", "new-1"]);
  });

  it("pendingDeletes drops an id whose line is gone or cancelled on the server", () => {
    const fresh = [line("a", 5, { status: "CANCELLED" }), line("b", 3)];
    expect(rebasePendingDeletes(["a", "b"], fresh)).toEqual(["b"]);
    expect(rebasePendingDeletes(["z"], fresh)).toEqual([]);
  });

  describe("W-3175: a line delivered since the editor opened", () => {
    const delivered = [
      line("a", 5, { deliveredQty: 5, lineEditMode: "CORRECT" }),
      line("b", 3, { deliveredQty: 3, lineEditMode: "CORRECT" }),
    ];

    it("a removal queued before is dropped, the line is back in the editor and counted", () => {
      const r = rebaseEditItems(seedAll([base[1]]), base, delivered, deps);
      expect(rebasePendingDeletes(["a"], delivered, base)).toEqual([]);
      expect(r.items.map((i) => i.id).sort()).toEqual(["a", "b"]);
      expect(r.conflicts).toBe(1);
      expect(buildItemUpdates(r.items, delivered)).toEqual([]);
    });

    it("a 'Not available' typed before is asked again too", () => {
      const edits = seedAll(base);
      edits[0] = { ...edits[0], cancelled: true };
      const r = rebaseEditItems(edits, base, delivered, deps);
      expect(r.conflicts).toBe(1);
      expect(buildItemUpdates(r.items, delivered)).toEqual([]);
    });

    it("W-3624: a typed box split stays, with the delivered note of the fresh line", () => {
      const edits = seedAll(base);
      edits[0] = { ...edits[0], qty: 30, unitsPerBox: 12, boxSplit: true };
      const r = rebaseEditItems(edits, base, delivered, deps);
      expect(r.conflicts).toBe(0);
      expect(r.items[0]).toMatchObject({ qty: 30, boxSplit: true });
      expect(r.items[0]).toMatchObject({ correctable: true, deliveredNote: 5 });
    });

    it.each([
      ["a substitute", { substituteProductId: "p-sub" }],
      ["another unit", { unitLabel: "Case" }],
    ])(
      "W-3624: %s picked before is undone and named, a delivered line can't take it",
      (_n, pick) => {
        const edits = seedAll(base);
        edits[0] = { ...edits[0], ...pick };
        const r = rebaseEditItems(edits, base, delivered, deps);
        expect(r.back).toEqual(["Item a"]);
        expect(buildItemUpdates(r.items, delivered)).toEqual([]);
      },
    );

    const mode = (l: OrderItem, reason: string) =>
      ({ ...l, deliveredQty: 3, lineEditMode: "LOCKED", lockedReason: reason }) as OrderItem;

    it.each([
      ["a substitute", { substituteProductId: "p-sub" }],
      ["another unit", { unitLabel: "Case" }],
      ["a box split", { qty: 30, unitsPerBox: 12, boxSplit: true }],
    ])(
      "W-3624: %s on a line that is locked now is undone and named, the rest stays",
      (_n, pick) => {
        const edits = seedAll(base);
        edits[0] = { ...edits[0], ...pick };
        edits[1] = { ...edits[1], unitPrice: 12 };
        const locked = delivered.map((l) => mode(l, "REOPEN_FIRST"));
        const r = rebaseEditItems(edits, base, locked, deps);
        expect(r.back).toEqual(["Item a"]);
        expect(buildItemUpdates(r.items, locked)).toEqual([
          expect.objectContaining({ id: "b", unitPrice: 12 }),
        ]);
      },
    );

    it.each([
      ["a substitute", { substituteProductId: "p-sub" }],
      ["another unit", { unitLabel: "Case" }],
      ["a box split", { qty: 30, unitsPerBox: 12, boxSplit: true }],
    ])(
      "W-3624: %s on a line locked at open, locked for another reason now, is undone",
      (_n, pick) => {
        const opened = [mode(base[0], "STATUS"), base[1]]; // part delivered, out again
        const edits = seedAll(opened);
        edits[0] = { ...edits[0], ...pick };
        edits[1] = { ...edits[1], unitPrice: 12 };
        const fresh = [mode(base[0], "ROUTE"), base[1]]; // the driver part-delivers again
        const r = rebaseEditItems(edits, opened, fresh, deps);
        expect(r.back).toEqual(["Item a"]);
        expect(buildItemUpdates(r.items, fresh)).toEqual([
          expect.objectContaining({ id: "b", unitPrice: 12 }),
        ]);
        expect(rebaseEditItems(edits, opened, opened, deps).back).toEqual([]); // nothing moved: the swap stays
      },
    );

    it("W-3624: a removal or 'Not available' on a line a driver delivered since is undone and named", () => {
      const fresh = [mode(base[0], "ROUTE"), base[1]];
      const struck = [{ ...seedAll(base)[0], cancelled: true }, seedAll(base)[1]];
      expect(rebaseEditItems([struck[1]], base, fresh, deps).back).toEqual(["Item a"]);
      expect(rebasePendingDeletes(["a", "b"], fresh, base)).toEqual(["b"]);
      expect(rebaseEditItems(struck, base, fresh, deps).back).toEqual(["Item a"]);
      // delivered in the office: the removal waits for the reopen, which asks
      expect(rebasePendingDeletes(["a"], [mode(base[0], "REOPEN_FIRST")], base)).toEqual(["a"]);
    });

    const part = "PARTIALLY_DELIVERED";
    const named = "Put back as it was, already delivered: Item a";
    type Order = { status: string; lines: OrderItem[] };
    /** Reload through its one door, which also carries the order's status. */
    const reload = (edits: EditItemState[], from: Order, to: Order, removed: string[] = []) => {
      let [items, pending] = [edits, removed];
      const said = rebaseOnReload(
        {
          editItems: edits,
          editShippingFee: 0,
          editCredits: [],
          creditsTouched: false,
          deps,
          setEditItems: (f) => void (items = f(items)),
          setPendingDeletes: (f) => void (pending = f(pending)),
          setEditShippingFee: () => undefined,
          setEditCredits: () => undefined,
          setCreditsTouched: () => undefined,
        },
        to,
        from,
      );
      return { said, items, pending };
    };

    it.each([
      ["staff count, the order was out", "ROLE", "OUT_FOR_DELIVERY", { qty: 9 }],
      [
        "staff swap, the order was confirmed",
        "ROLE",
        "CONFIRMED",
        { substituteProductId: "p-sub" },
      ],
      ["admin count on a line sold by unit", "UNIT", "OUT_FOR_DELIVERY", { qty: 9 }],
      ["staff 'Not available'", "ROLE", "OUT_FOR_DELIVERY", { cancelled: true }],
    ])(
      "W-3624: same lock reason, part delivered since: %s goes back, named",
      (_n, reason, was, pick) => {
        const lines = [mode(base[0], reason), base[1]];
        const edits = seedAll(lines);
        const typed = [
          { ...edits[0], ...pick },
          { ...edits[1], unitPrice: 12 },
        ];
        const r = reload(typed, { status: was, lines }, { status: part, lines });
        expect(r.said).toBe(named);
        expect(buildItemUpdates(r.items, lines)).toEqual([
          expect.objectContaining({ id: "b", unitPrice: 12 }),
        ]);
      },
    );

    it("W-3624: same lock reason, part delivered since: a removal goes back, named", () => {
      const lines = [mode(base[0], "ROLE"), base[1]];
      const out = { status: "OUT_FOR_DELIVERY", lines };
      const r = reload([seedAll(lines)[1]], out, { status: part, lines }, ["a"]);
      expect([r.said, r.pending]).toEqual([named, []]);
      expect(r.items.map((i) => i.id)).toEqual(["b", "a"]);
    });

    it("W-3624: part delivered at open and now, same lock reason: typing stays", () => {
      const lines = [mode(base[0], "ROLE"), base[1]];
      const edits = seedAll(lines);
      edits[0] = { ...edits[0], qty: 9 };
      const r = reload(edits, { status: part, lines }, { status: part, lines });
      expect([r.said, r.items[0].qty]).toEqual([null, 9]);
    });

    it.each(["ROUTE", "ON_RUN", "RETURN", "ROLE", "UNIT"])(
      "W-3624: part delivered, a typed count on a line locked since (%s) goes back, named; the rest saves",
      (reason) => {
        const edits = seedAll(base);
        edits[0] = { ...edits[0], qty: 9 };
        edits[1] = { ...edits[1], unitPrice: 12 };
        const fresh = [mode(base[0], reason), base[1]];
        const r = reload(
          edits,
          { status: "CONFIRMED", lines: base },
          { status: part, lines: fresh },
        );
        expect(r.said).toBe(named);
        expect(buildItemUpdates(r.items, fresh)).toEqual([
          expect.objectContaining({ id: "b", unitPrice: 12 }),
        ]);
      },
    );

    it.each([
      ["staff, delivered by the office", "ROLE", "DELIVERED"],
      ["a line sold by unit", "UNIT", "DELIVERED"],
      ["staff, the order is out", "ROLE", "OUT_FOR_DELIVERY"],
      ["an admin, the order is out", "STATUS", "OUT_FOR_DELIVERY"],
      ["a count that waits for the reopen", "REOPEN_FIRST", "DELIVERED"],
      ["reopened, a driver delivered it", "ROUTE", "CONFIRMED"],
      ["reopened, partly invoiced", "SPLIT_BILL", "CONFIRMED"],
    ])(
      "W-3624: a typed count and price stay where the server takes them: %s",
      (_n, reason, status) => {
        const edits = seedAll(base);
        edits[0] = { ...edits[0], qty: 9, unitPrice: 12 };
        const lines = [mode(base[0], reason), base[1]];
        const r = reload(edits, { status: "CONFIRMED", lines: base }, { status, lines });
        expect(r.said).toBeNull();
        expect(r.items[0]).toMatchObject({ qty: 9, unitPrice: 12 });
      },
    );

    it("W-3624: a note alone stays on a line locked since, and an untouched line isn't named", () => {
      const edits = seedAll(base);
      const fresh = [mode(base[0], "ROUTE"), base[1]];
      const noted = { ...edits[0], notes: "call first" };
      const [from, to] = [
        { status: "CONFIRMED", lines: base },
        { status: part, lines: fresh },
      ];
      const r = reload([noted, edits[1]], from, to);
      expect([r.said, r.items[0].notes]).toEqual([null, "call first"]);
      expect(reload(edits, from, to).said).toBeNull();
    });

    it("W-3647: a line's own discount survives Reload, the reopen and being put back", () => {
      const off = (ls: OrderItem[]) => ls.map((l) => ({ ...l, lineDiscount: "4.00" }));
      const typed = { ...seedAll(off(base))[0], qty: 6 };
      const struck = { ...seedAll(off(base))[1], cancelled: true };
      const repriced = off([line("a", 5, { unitPrice: 12 }), line("b", 3)]);
      const amounts = (fresh: OrderItem[], edits = [typed, struck]) =>
        rebaseEditItems(edits, off(base), fresh, deps).items.map(editLineSubtotal);
      expect(amounts(repriced)).toEqual([68, 26]); // Reload: 6 x 12 - 4
      expect(amounts(off(delivered))).toEqual([56, 26]); // the reopen; b put back: 3 x 10 - 4
      expect(amounts(off(delivered), [typed])).toEqual([56, 26]); // b removed, put back
    });

    it("a removal queued on a line that was delivered already stands", () => {
      const r = rebaseEditItems(seedAll([delivered[1]]), delivered, delivered, deps);
      expect(rebasePendingDeletes(["a"], delivered, delivered)).toEqual(["a"]);
      expect(r.items.map((i) => i.id)).toEqual(["b"]);
      expect(r.conflicts).toBe(0);
    });
  });
});

describe("rebaseOnReload: fee and credits follow the same rule as a line field (row 372)", () => {
  function run(
    state: { fee: number; credits: any[]; touched: boolean; pending?: string[] },
    base: { fee: number; credits: any[] },
    fresh: { fee: number; credits: any[] },
  ) {
    const out = {
      fee: state.fee,
      credits: state.credits,
      touched: state.touched,
      pending: state.pending ?? [],
    };
    const said = rebaseOnReload(
      {
        editItems: [] as EditItemState[],
        editShippingFee: state.fee,
        editCredits: state.credits,
        creditsTouched: state.touched,
        deps,
        setEditItems: () => undefined,
        setPendingDeletes: (f) => {
          out.pending = f(out.pending);
        },
        setEditShippingFee: (f) => {
          out.fee = f(out.fee);
        },
        setEditCredits: (c) => {
          out.credits = c;
        },
        setCreditsTouched: (t) => {
          out.touched = t;
        },
      },
      { lines: [], fee: fresh.fee, credits: fresh.credits },
      { lines: [], fee: base.fee, credits: base.credits },
    );
    return { n: said ? 1 : 0, ...out };
  }

  it("the user did not touch the fee: another writer's fee is taken and nothing is counted", () => {
    const r = run(
      { fee: 10, credits: [], touched: false },
      { fee: 10, credits: [] },
      { fee: 15, credits: [] },
    );
    expect(r.fee).toBe(15);
    expect(r.n).toBe(0);
  });

  it("the user changed the fee and nobody else did: theirs stands", () => {
    const r = run(
      { fee: 12, credits: [], touched: false },
      { fee: 10, credits: [] },
      { fee: 10, credits: [] },
    );
    expect(r.fee).toBe(12);
  });

  it("both changed the fee to different values: the server's stands and the page is told", () => {
    const r = run(
      { fee: 12, credits: [], touched: false },
      { fee: 10, credits: [] },
      { fee: 15, credits: [] },
    );
    expect(r.fee).toBe(15);
    expect(r.n).toBe(1);
  });

  it("another operator applied a credit while the user's stale selection was touched: the server's set stands", () => {
    const mine = [{ creditNoteId: "A", amount: 5 }];
    const theirs = [{ creditNoteId: "B", amount: 7 }];
    const r = run(
      { fee: 0, credits: mine, touched: true },
      { fee: 0, credits: [] },
      { fee: 0, credits: theirs },
    );
    expect(r.credits).toEqual(theirs); // B is NOT pulled back by sending [A]
    expect(r.touched).toBe(false);
    expect(r.n).toBe(1);
  });

  it("credits unchanged by anyone: the user's touched selection is left alone", () => {
    const mine = [{ creditNoteId: "A", amount: 5 }];
    const r = run(
      { fee: 0, credits: mine, touched: true },
      { fee: 0, credits: [] },
      { fee: 0, credits: [] },
    );
    expect(r.credits).toEqual(mine);
    expect(r.touched).toBe(true);
  });

  it("a queued delete of a line that vanished is dropped", () => {
    const r = run(
      { fee: 0, credits: [], touched: false, pending: ["gone"] },
      { fee: 0, credits: [] },
      { fee: 0, credits: [] },
    );
    expect(r.pending).toEqual([]); // fresh has no lines, so "gone" does not exist any more
  });
});
