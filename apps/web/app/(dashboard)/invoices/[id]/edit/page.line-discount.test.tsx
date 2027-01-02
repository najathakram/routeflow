import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import EditInvoicePage from "./page";

/** W-3647, W-3164: a sent sale's line shows the discount its order line keeps, works with it and sends it as shown. */
let mockInvoice: Record<string, unknown>;
/** The re-read after a failed save: the page then renders what it read. */
const mockRefetch = jest.fn();
let mockError = false;
/** Cola also sells by the Case of 12, 20.00 a box. */
let mockUnits = false;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();
const push = jest.fn();
let mockPriceAllowed = true;
const createdProduct = { id: "p-new", name: "New soda", pricePerUnit: 3, unitsPerBox: null };

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceAllowed,
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({
    data: mockInvoice,
    isLoading: false,
    isError: mockError,
    refetch: () => mockRefetch(),
  }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
  useVoidSale: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: previewMutate, isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => mockUnits,
  useUnitsFlag: () => ({ enabled: mockUnits, isLoading: false, isError: false }),
  useProductUnits: () => ({
    data: mockUnits
      ? [{ id: "u-case", label: "Case", factorToBase: 12, price: 216, sortOrder: 0 }]
      : undefined,
    isLoading: false,
    isError: false,
  }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({
    data: mockUnits ? [{ id: "p-cola", name: "Cola", pricePerUnit: 20, unitsPerBox: 12 }] : [],
  }),
  useProducts: () => ({
    data: {
      data: [
        { id: "p-box", name: "Cola box", pricePerUnit: 24, unitsPerBox: 12 },
        { id: "p-mint", name: "Mint", pricePerUnit: 3 },
      ],
    },
  }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({
    isOpen,
    onCreated,
  }: {
    isOpen: boolean;
    onCreated: (p: unknown) => void;
  }) =>
    isOpen ? <button onClick={() => onCreated(createdProduct)}>Save new product</button> : null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("../../../credit-notes/_components/CreditMemoForm", () => ({
  useCreditMemoModes: () => ({ products: true, amount: true }),
  CreditMemoForm: ({ open, invoice }: { open: boolean; invoice: { invoiceNumber: string } }) =>
    open ? <div role="dialog" aria-label={`New credit memo for ${invoice.invoiceNumber}`} /> : null,
}));

/** 10 x 20.00 less 10.00. `lineDiscount` is the server's: in full while the line is too low for it. */
const line = (extra: Record<string, unknown> = {}) => ({
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p-cola",
  description: "Cola",
  qty: 10,
  unitPrice: 20,
  taxRate: 0,
  discount: 10,
  subtotal: 190,
  lineDiscount: 10,
  ...extra,
});
const open = (extra: Record<string, unknown> = {}, invoice: Record<string, unknown> = {}) => {
  mockInvoice = {
    id: "inv-1",
    invoiceNumber: "INV-x",
    customerId: "c1",
    customer: { id: "c1", businessName: "Acme" },
    orderId: "o1",
    status: "SENT",
    issueDate: "2026-09-20T00:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    discount: 0,
    shippingFee: 0,
    issuedEditOn: true,
    editAction: "EDIT",
    items: [line(extra)],
    payments: [],
    ...invoice,
  };
  renderWithProviders(<EditInvoicePage />);
};
const user = userEvent.setup();
const typePrice = async (to: string) => {
  const box = screen.getByLabelText(/^(unit )?price/i);
  await user.clear(box);
  await user.type(box, to);
  await user.tab();
};
/** The line's own figure and the Total. */
const figures = (amount: string) => expect(screen.getAllByText(amount).length).toBeGreaterThan(1);
const sent = async () => {
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(previewMutate).toHaveBeenCalled());
  return previewMutate.mock.calls.at(-1)![0].items[0];
};

beforeEach(() => {
  [updateMutate, previewMutate, toast, push].forEach((m) => m.mockReset());
  mockPriceAllowed = true;
  mockUnits = false;
});

describe("W-3647 T20: a line discount on a sent sale", () => {
  it.each([
    [10, "$170.00"],
    [0, "$180.00"], // nothing records a discount: the save bills it so
  ])(
    "a row that recorded %s, price 18.00: %s, and it goes back as it was",
    async (discount, total) => {
      open({ discount, lineDiscount: undefined });
      await typePrice("18");
      figures(total);
      expect(await sent()).toMatchObject({ unitPrice: 18, discount });
    },
  );

  it.each([
    ["10.00", "$170.00"],
    [null, "$175.00"], // an old line: the row's own
  ])("the server's %s as text or empty, price 18.00: %s", async (lineDiscount, total) => {
    open({ discount: "5.00", lineDiscount });
    await typePrice("18");
    figures(total);
  });

  it("price 0.50: 0.00 and it can be saved", async () => {
    open();
    await typePrice("0.5");
    figures("$0.00");
    expect(await sent()).toMatchObject({ unitPrice: 0.5, discount: 10 });
    expect(screen.queryByText(/discount cannot exceed/i)).not.toBeInTheDocument();
  });

  it("step 6: at 0.50 the line says how much of its discount is used, at 20.00 it doesn't", async () => {
    open();
    expect(screen.queryByText(/^Discount \$/)).not.toBeInTheDocument();
    await typePrice("0.5");
    expect(screen.getByText("Discount $10.00, $5.00 used")).toBeInTheDocument();
    await typePrice("20");
    expect(screen.queryByText(/^Discount \$/)).not.toBeInTheDocument();
  });

  it("a line it gave way on opens with it in full, and 20.00 shows 190.00", async () => {
    open({ unitPrice: 0.5, discount: 5, subtotal: 0 });
    expect(screen.getByLabelText("Disc. $")).toHaveValue("10.00");
    figures("$0.00");
    await typePrice("20");
    figures("$190.00");
  });

  it("another product: no discount, and the note says so", async () => {
    open();
    const box = screen.getByDisplayValue("Cola");
    await user.clear(box);
    await user.type(box, "Mint");
    await user.click(await screen.findByRole("button", { name: /^mint/i }));
    expect(screen.getByText("The discount on this line was removed.")).toBeInTheDocument();
    expect(screen.getByLabelText("Disc. $")).toHaveValue("0.00");
  });

  it("guard: a draft of its own still refuses a discount above the line", async () => {
    open({ orderItemId: null }, { orderId: null, status: "DRAFT", issuedEditOn: false });
    await typePrice("0.5");
    await user.click(screen.getAllByRole("button", { name: /save/i }).at(-1)!);
    expect(await screen.findByText(/discount cannot exceed/i)).toBeInTheDocument();
    figures("$0.00");
    expect(screen.getByText("Discount can be $5.00 at most")).toBeInTheDocument();
  });
});

describe("W-3164: the discount typed on a sent sale", () => {
  const box = () => screen.getByLabelText("Disc. $");
  const typeDiscount = async (to: string) => {
    await user.clear(box());
    if (to) await user.type(box(), to);
    await user.tab();
  };
  /** 10 x 5.00, no discount. */
  const plain = { unitPrice: 5, discount: 0, lineDiscount: 0, subtotal: 50 };

  it("5.00 off 50.00 shows 45.00 and is sent as 5", async () => {
    open(plain);
    expect(box()).toBeEnabled();
    await typeDiscount("5");
    figures("$45.00");
    expect(await sent()).toMatchObject({ id: "li-1", qty: 10, unitPrice: 5, discount: 5 });
  });

  it("cleared: 200.00, and 0 is sent", async () => {
    open();
    await typeDiscount("");
    figures("$200.00");
    expect((await sent()).discount).toBe(0);
  });

  it("an answer that carried no discount: none is sent", async () => {
    open({ discount: undefined, lineDiscount: undefined });
    await typePrice("18");
    expect((await sent()).discount).toBeUndefined();
  });

  it("an old line below zero: its discount stays unsent", async () => {
    open({ discount: -2, lineDiscount: null, subtotal: 202 });
    await typePrice("18");
    expect((await sent()).discount).toBeUndefined();
  });

  it("a line given away beside 50.00, its price lowered: the page shows 50.00, as the save bills it", async () => {
    const boxes = { boxes: 12, pieces: 0, unitsPerBox: 10, qty: 120, promoFreeUnits: 2 };
    const given = line({ ...boxes, unitPrice: 35, discount: 350, lineDiscount: null, subtotal: 0 });
    const other = line({ ...plain, id: "li-2", orderItemId: "oi-2", productId: "p-mint" });
    open({}, { items: [given, other] });
    const [price] = screen.getAllByLabelText(/^(unit )?price/i);
    await user.clear(price);
    await user.type(price, "28");
    await user.tab();
    figures("$50.00");
    expect(screen.getAllByText("$0.00").length).toBeGreaterThan(0);
    expect(screen.queryByText("$386.00")).toBeNull();
    expect(await sent()).toMatchObject({ id: "li-1", unitPrice: 28, discount: 350 });
  });

  it("more than the line: Save says so, nothing is sent", async () => {
    open(plain);
    await typeDiscount("60");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByText(/discount cannot exceed/i)).toBeInTheDocument();
    expect(previewMutate).not.toHaveBeenCalled();
  });

  it("closed without the right to change prices", () => {
    mockPriceAllowed = false;
    open();
    expect(box()).toBeDisabled();
  });

  it("closed on the returned-check fee", () => {
    open({ orderItemId: null, productId: null, systemKind: "NSF_FEE" });
    expect(box()).toBeDisabled();
  });

  it("closed on a line with another product: the order has no such line yet", async () => {
    open();
    const name = screen.getByDisplayValue("Cola");
    await user.clear(name);
    await user.type(name, "Mint");
    await user.click(await screen.findByRole("button", { name: /^mint/i }));
    expect(box()).toBeDisabled();
  });

  describe("another line on the order, and the answer to the save is lost", () => {
    const stored = { id: "li-2", orderItemId: "oi-2", discount: 0, lineDiscount: null };
    /** Saves; the invoice then reads back with `row` on it. */
    const lost = async (row: Record<string, unknown>) => {
      const items = [line({ ...stored, ...row })];
      const data = { ...mockInvoice, updatedAt: "2026-12-02T00:00:00.000Z", items };
      mockRefetch.mockResolvedValue({ data, isError: false });
      const preview = { route: "in_place", stockEffect: [], resyncs: {}, creditedBefore: 0 };
      previewMutate.mockImplementation((_dto, o) => o.onSuccess(preview));
      updateMutate.mockImplementation((_dto, o) => o.onError(new Error("Network Error")));
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      await waitFor(() => expect(mockRefetch).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByText(/already taken off/)).toBeNull());
      expect(toast.mock.calls.map((c) => c[0].title)).toEqual(["Saved"]);
      expect(push).toHaveBeenCalledWith("/invoices/inv-1?saved=issued");
    };

    it("a product created on it: its box is closed at 0.00, and the save counts as saved", async () => {
      open();
      const name = screen.getByDisplayValue("Cola");
      await user.clear(name);
      await user.type(name, "New soda");
      await user.click(await screen.findByRole("button", { name: /create new product/i }));
      await user.click(screen.getByRole("button", { name: "Save new product" }));
      expect(box()).toBeDisabled();
      expect(box()).toHaveValue("0.00");
      await lost({ productId: "p-new", description: "New soda", unitPrice: 3, subtotal: 30 });
    });

    it("a Case back on the plain pack: the save counts as saved, no line shows twice", async () => {
      mockUnits = true;
      const pack = { boxes: 3, pieces: 0, unitsPerBox: 12 };
      open({ ...pack, qty: 36, unitPrice: 216, subtotal: 638, unitLabel: "Case" });
      await user.selectOptions(screen.getByRole("combobox", { name: "Sell Cola by" }), "");
      await lost({ ...pack, boxes: 1, qty: 12, unitPrice: 20, subtotal: 20 });
    });
  });

  describe("beside the invoice's own discount, a line gives way as the save has it", () => {
    /** Lines of 10 x 5.00: [discount, what the saved line comes to, more]. */
    const beside = (off: number, lines: [number, number, object?][], invoice = {}) => {
      const items = lines.map(([lineDiscount, subtotal, more], i) => {
        const ids = { id: `li-${i}`, orderItemId: `oi-${i}`, productId: `p-${i}` };
        return line({ ...plain, ...ids, lineDiscount, discount: 50 - subtotal, subtotal, ...more });
      });
      open({}, { discount: off, items, ...invoice });
    };
    const typeIn = async (i: number, to: string) => {
      const input = screen.getAllByLabelText("Disc. $")[i]!;
      await user.clear(input);
      if (to) await user.type(input, to);
      await user.tab();
    };
    /** The summary's rows as they read, and the save bar's total. */
    const summary = () => {
      const rows = [...screen.getByTestId("invoice-summary-card").querySelectorAll("dl > div")];
      return rows.map((r) => r.textContent);
    };
    const saved: [number, number][] = [
      [50, 50],
      [50, 0],
      [50, 0],
    ];

    it("row 1: 50.00 off the last of three lines beside 50.00: 0.00 while typing", async () => {
      beside(50, [
        [50, 0],
        [50, 50],
        [0, 50],
      ]);
      await typeIn(2, "50");
      expect(summary()).toEqual(["Subtotal$0.00", "Total$0.00"]);
      expect(screen.queryByText(/-\$|\$-/)).toBeNull();
      await sent();
      expect(previewMutate.mock.calls.at(-1)![0]).toMatchObject({ discount: 50 }); // as typed
    });

    it("row 1: and when it opens again", () => {
      beside(50, saved);
      expect(summary()).toEqual(["Subtotal$0.00", "Total$0.00"]);
      expect(screen.queryByText(/-\$|\$-/)).toBeNull();
    });

    it("row 2: with 7.50 shipping: 7.50", () => {
      beside(50, saved, { shippingFee: 7.5 });
      expect(summary()).toEqual(["Subtotal$0.00", "Shipping$7.50", "Total$7.50"]);
    });

    it("row 3: two lines, 50.00 off one, 60.00 off the invoice: 0.00, and 50.00 of it counts", () => {
      beside(60, [
        [50, 10],
        [0, 50],
      ]);
      expect(summary()).toEqual(["Subtotal$50.00", "Discount-$50.00", "Total$0.00"]);
    });

    it("row 4: one line cleared: 0.00, and the next save sends what is shown", async () => {
      beside(50, saved);
      await typeIn(0, "");
      expect(summary()).toEqual(["Subtotal$50.00", "Discount-$50.00", "Total$0.00"]);
      await sent();
      const { items, discount } = previewMutate.mock.calls.at(-1)![0];
      expect([discount, ...items.map((i: any) => i.discount)]).toEqual([50, 0, 50, 50]);
    });

    it("row 4: and so on lines sold by the Case", async () => {
      mockUnits = true;
      const box = { unitLabel: "Case", boxes: 10, pieces: 0, unitsPerBox: 12, qty: 120 };
      beside(
        50,
        saved.map(([less, now]) => [less, now, box]),
      );
      // a Case line nobody changed shows its stored 50.00 (W-3832)
      expect(summary()).toEqual(["Subtotal$50.00", "Discount-$50.00", "Total$0.00"]);
      await typeIn(1, "");
      expect(summary()).toEqual(["Subtotal$50.00", "Discount-$50.00", "Total$0.00"]);
    });

    const cases = (boxes: number, more: object) => ({
      unitLabel: "Case",
      boxes,
      pieces: 0,
      unitsPerBox: 12,
      qty: boxes * 12,
      ...more,
    });
    it.each<[string, number, number, object, string]>([
      [
        "12 Cases with 2 free",
        0,
        350,
        cases(12, { unitPrice: 35, promoFreeUnits: 2, discount: 0 }),
        "Total$390.00",
      ],
      ["stored 45.00, its split says 50.00", 0, 45, cases(10, { discount: 0 }), "Total$85.00"],
      [
        "stored 55.00 less 5.00, its split says 50.00",
        5,
        50,
        cases(10, { discount: 5 }),
        "Total$90.00",
      ],
    ])(
      "row 6: an unchanged Case line, %s, beside 50.00 and 10.00 off: the saved total",
      (_what, less, now, more, total) => {
        beside(10, [
          [less, now, more],
          [0, 50],
        ]);
        expect(summary().at(-1)).toBe(total);
      },
    );

    // a new price there bills the line in full, which only the server knows (a void bill): it must say so before the save
    it("row 7: a new price on a line given away: What changes shows the server's 10.00 first", async () => {
      const kept = { route: "in_place", wouldRefuse: null, retryable: false, statusAfter: "SENT" };
      const answer = { ...kept, totalAfter: 10, subtotalAfter: 60, balanceAfter: 10, stock: [] };
      const saleEdit = { shippedCuts: [], byAnswer: { KEPT: answer, CAME_BACK: answer } };
      const server = {
        ...answer,
        statusBefore: "SENT",
        creditedBefore: 0,
        totalBefore: 0,
        saleEdit,
      };
      previewMutate.mockImplementation((_dto, o) => o.onSuccess(server));
      beside(50, saved, { order: { status: "DELIVERED" } });
      const price = screen.getAllByLabelText(/^(unit )?price/i)[1]!;
      await user.clear(price);
      await user.type(price, "6");
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(screen.getByRole("heading", { name: "What changes" })).toBeInTheDocument();
      expect(screen.getByText("$0.00 → $10.00")).toBeInTheDocument();
      expect(updateMutate).not.toHaveBeenCalled();
    });

    // the saved totals: row 21 of sale-line-discount-edit.db.spec.ts
    it.each([
      ["after tax", "LEGACY_POST_TAX", ["Subtotal$0.00", "Tax$4.00", "Total$4.00"]],
      ["before tax", "PRE_TAX", ["Subtotal$0.00", "Total$0.00"]],
    ])("row 5: 8 %% tax, the discount %s: the saved total", (_what, discountTaxBase, rows) => {
      beside(
        50,
        saved.map(([less, now]) => [less, now, { taxRate: 0.08 }]),
        { discountTaxBase },
      );
      expect(summary()).toEqual(rows);
    });

    it.each([
      ["after tax", "LEGACY_POST_TAX", ["Tax$4.00", "Shipping$7.50", "Total$11.50"]],
      ["before tax", "PRE_TAX", ["Shipping$7.50", "Total$7.50"]],
    ])("row 5: and with 7.50 shipping, %s", (_what, discountTaxBase, rows) => {
      beside(
        50,
        saved.map(([less, now]) => [less, now, { taxRate: 0.08 }]),
        { discountTaxBase, shippingFee: 7.5 },
      );
      expect(summary()).toEqual(["Subtotal$0.00", ...rows]);
    });

    // the saved totals: line-discount-ends.db.spec.ts
    describe("W-4004: a new price or count on a line that can't keep its discount, before the save", () => {
      const two: [number, number][] = [
        [50, 10],
        [50, 0],
      ];
      const withThird: [number, number][] = [
        [50, 0],
        [50, 0],
        [0, 50],
      ];
      /** The line that took its discount back isn't the one that changes. */
      const other: [number, number][] = [
        [50, 0],
        [50, 50],
        [50, 0],
      ];
      const tenCases = { unitLabel: "Case", boxes: 10, pieces: 0, unitsPerBox: 12, qty: 120 };
      const PRICE = /^(unit )?price/i;
      const type = async (label: string | RegExp, to: string) => {
        const input = screen.getAllByLabelText(label)[0]!;
        await user.clear(input);
        await user.type(input, to);
        await user.tab();
      };
      const start = (off: number, lines: [number, number][], kind: string, ends = true) =>
        beside(
          off,
          lines.map(([less, now]) => [less, now, kind === "Case" ? tenCases : {}]),
          { discountEnds: ends ? lines.flatMap(([less], i) => (less ? [`li-${i}`] : [])) : [] },
        );
      const rows = (["Case", "plain"] as const).flatMap((kind) => [
        { kind, what: "price 6.00", off: 50, lines: saved, label: PRICE, to: "6", total: "10.00" },
        { kind, what: "another", off: 50, lines: other, label: PRICE, to: "6", total: "10.00" },
        { kind, what: "price 9.00", off: 50, lines: saved, label: PRICE, to: "9", total: "40.00" },
        { kind, what: "count 12", off: 50, lines: saved, label: "Qty", to: "12", total: "10.00" },
        { kind, what: "two lines", off: 10, lines: two, label: PRICE, to: "6", total: "50.00" },
        { kind, what: "a third", off: 50, lines: withThird, label: PRICE, to: "4", total: "40.00" },
      ]);

      it.each(rows)(
        "$kind lines, $what: $total",
        async ({ kind, off, lines, label, to, total }) => {
          start(off, lines, kind);
          expect(summary().at(-1)).toBe("Total$0.00");
          await type(label, to);
          expect(summary().at(-1)).toBe(`Total$${total}`);
        },
      );

      it("the line's amount and the subtotal say so too, and the box goes back as it was", async () => {
        start(50, saved, "plain");
        await type(PRICE, "6");
        expect(summary()).toEqual(["Subtotal$60.00", "Discount-$50.00", "Total$10.00"]);
        const amounts = screen.getAllByTestId("line-amount").map((a) => a.textContent);
        expect(amounts).toEqual(["$60.00", "$0.00", "$0.00"]);
        expect((await sent()).discount).toBe(50);
      });

      it("8 % tax, the discount after tax: 47.20", async () => {
        const taxed = withThird.map(([less, now]) => [less, now, { taxRate: 0.08 }]);
        const more = { discountEnds: ["li-0", "li-1"], discountTaxBase: "LEGACY_POST_TAX" };
        beside(50, taxed as [number, number, object][], more);
        await type(PRICE, "4");
        expect(summary().at(-1)).toBe("Total$47.20");
      });

      it("guard: a line with free units, which the server doesn't name: 0.00 (the save: 2.00)", async () => {
        const free = { qty: 12, promoFreeUnits: 2 };
        beside(50, [[50, 0, free], [50, 50], [50, 0]], { discountEnds: [] }); // prettier-ignore
        await type(PRICE, "8.5");
        expect(summary().at(-1)).toBe("Total$0.00");
      });

      it("guard: a discount only the delivered draft got, so none is named: 0.00 (the save: 0.00)", async () => {
        const less = { lineDiscount: 20, discount: 20, subtotal: 30 };
        beside(50, [[20, 30, less], [20, 30, less]], { discountEnds: [] }); // prettier-ignore
        await type(PRICE, "2.5");
        expect(summary().at(-1)).toBe("Total$0.00");
      });

      it("the note under the box: a discount that ends isn't used", async () => {
        start(50, withThird, "plain");
        await type(PRICE, "4");
        expect(screen.queryByText(/\$40\.00 used/)).toBeNull();
      });

      it("guard: a line that keeps its discount: 0.00", async () => {
        start(50, saved, "plain", false);
        await type(PRICE, "6");
        expect(summary().at(-1)).toBe("Total$0.00");
      });

      it("guard: a delivered draft's save keeps every discount: 0.00", async () => {
        const draft = { status: "DRAFT", issuedEditOn: false, order: { status: "DELIVERED" } };
        beside(50, saved, { ...draft, discountEnds: ["li-0", "li-1", "li-2"] });
        await type(PRICE, "6");
        expect(summary().at(-1)).toBe("Total$0.00");
      });

      it("guard: a price typed back: 0.00 again", async () => {
        start(50, saved, "Case");
        await type(PRICE, "6");
        await type(PRICE, "5");
        expect(summary().at(-1)).toBe("Total$0.00");
      });

      it("guard: 12.00 leaves something after its discount, so it keeps it: 20.00", async () => {
        start(50, saved, "plain");
        await type(PRICE, "12");
        expect(summary().at(-1)).toBe("Total$20.00");
      });

      it("guard: a discount typed on another line: every box counts as shown", async () => {
        start(50, saved, "plain");
        await type(PRICE, "6");
        await typeIn(1, "45");
        expect(summary().at(-1)).toBe("Total$0.00");
      });
    });

    it("a returned-check fee is no goods: 25.00 stays due", () => {
      const fee = { orderItemId: null, productId: null, systemKind: "NSF_FEE", description: "Fee" };
      beside(50, [
        [50, 50],
        [0, 25, { ...fee, qty: 1, unitPrice: 25, discount: 0 }],
      ]);
      expect(summary().at(-1)).toBe("Total$25.00");
    });

    it.each([
      ["no line discount, 60.00 off 50.00", 60, [[0, 50]], "Discount-$60.00", "Total-$10.00"],
      ["more than the lines can give", 120, [[50, 50]], "Discount-$70.00", "Total-$70.00"],
      ["one below the goods", 10, [[5, 45]], "Discount-$10.00", "Total$35.00"],
    ])("guard: %s: %s", (_what, off, lines, discount, total) => {
      beside(off as number, lines as [number, number][]);
      expect(summary().slice(-2)).toEqual([discount, total]);
    });

    it("guard: an older invoice saved below 0.00 shows its own figure", () => {
      beside(50, [[0, 0, { orderItemId: null, discount: 80, lineDiscount: 80, subtotal: -30 }]]);
      expect(summary()).toEqual(["Subtotal-$30.00", "Discount-$50.00", "Total-$80.00"]);
    });
  });

  it("the note no longer names the discount", () => {
    open();
    expect(screen.getByText("Wording and tax stay as billed on a sent sale.")).toBeInTheDocument();
  });
});

describe("W-3647: the same line on a draft's own page", () => {
  const draft = (extra: Record<string, unknown> = {}) =>
    open(extra, { status: "DRAFT", issuedEditOn: false });
  const saved = async () => {
    await user.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    const body = updateMutate.mock.calls.at(-1)![0];
    return (body.data ?? body).items[0];
  };

  it("price 0.50, the box left alone: 0.00, saved, and the box is sent as it was shown", async () => {
    draft();
    await typePrice("0.5");
    figures("$0.00");
    expect(await saved()).toMatchObject({ unitPrice: 0.5, discount: 10 });
  });

  it.each(["oi-1", null])(
    "250.00 typed on a line of 200.00: never below 0.00, the box says what is possible (%s)",
    async (orderItemId) => {
      draft({ orderItemId });
      const box = screen.getByLabelText("Disc. $");
      await user.clear(box);
      await user.type(box, "250");
      await user.tab();
      figures("$0.00");
      expect(screen.queryByText(/-\$|\$-/)).toBeNull();
      expect(screen.getByText("Discount can be $200.00 at most")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /save/i }));
      expect(await screen.findByText(/discount cannot exceed/i)).toBeInTheDocument();
      expect(updateMutate).not.toHaveBeenCalled();
      await user.clear(box);
      await user.type(box, "200");
      await user.tab();
      expect(screen.queryByText(/at most/)).toBeNull();
      expect(await saved()).toMatchObject({ discount: 200 });
    },
  );

  it("billed again after a void, nothing recorded: the box shows 10.00 and the Total 190.00", async () => {
    draft({ lineDiscount: null });
    expect(screen.getByLabelText("Disc. $")).toHaveValue("10.00");
    figures("$190.00");
  });

  it("a row whose discount gave way, the price back: the box shows it in full", async () => {
    draft({ unitPrice: 0.5, discount: 5, subtotal: 0, lineDiscount: "10.00" });
    expect(screen.getByText("Discount $10.00, $5.00 used")).toBeInTheDocument();
    await typePrice("20");
    figures("$190.00");
    expect(await saved()).toMatchObject({ unitPrice: 20, discount: 10 });
  });
});
