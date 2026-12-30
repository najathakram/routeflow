import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import NewInvoicePage from "./page";
import { lineRowGrid } from "./row-grid";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Gum", pricePerUnit: "5" }
          : url === "/settings"
            ? { taxRate: 0 }
            : /\/price-summary$/.test(url)
              ? // PR-9: the price chip only exists once a past sale is known
                {
                  "prod-1": {
                    last3: [
                      {
                        date: "2026-09-26T12:00:00.000Z",
                        unitPrice: 4.5,
                        unitLabel: "Each",
                        unitsPerBox: null,
                        salePack: 1,
                      },
                    ],
                    low: 4.5,
                    high: 4.5,
                  },
                }
              : {},
      }),
    ),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
const mockRevert = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
  useRevertInvoiceToDraft: () => ({ mutateAsync: mockRevert }),
}));
const mockSaleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSaleMutate, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

async function openOtherCharge() {
  const user = userEvent.setup();
  renderWithProviders(
    <CostPage>
      <NewInvoicePage />
    </CostPage>,
  );
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  return user;
}

function lineRow(): HTMLElement {
  let el: HTMLElement | null = screen.getByLabelText("Unit price");
  while (el && !el.className.toString().includes("grid-cols")) el = el.parentElement;
  if (!el) throw new Error("no grid row found above the Unit price input");
  return el;
}
const cls = (el: Element) => el.className.toString().split(/\s+/);

async function lineAfterScan(basis: RegExp) {
  const user = userEvent.setup();
  renderWithProviders(
    <CostPage>
      <NewInvoicePage />
    </CostPage>,
  );
  await user.click(await screen.findByRole("button", { name: basis }));
  if (/new invoice/i.test(basis.source)) {
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
  }
  await act(async () => {
    capturedOnScan!("012345678905");
  });
  await screen.findByDisplayValue("Gum");
}

describe("W-1870 r2 row layout: Amount column, qty cell, trash", () => {
  beforeEach(() => jest.clearAllMocks());

  it("the header has an Amount column and the line total sits in the row's Amount cell, right-aligned at 14 px", async () => {
    await lineAfterScan(/fee or correction/i);
    expect(screen.getByText("Item details").parentElement).toHaveTextContent("Amount");
    const amount = within(lineRow()).getByTestId("line-total-amount");
    expect(amount.textContent).toBe("$5.00");
    expect(cls(amount)).toEqual(expect.arrayContaining(["text-right", "text-sm"]));
    expect(within(lineRow()).queryByText(/^= \$/)).toBeNull();
  });

  it("the Qty cell is a block at md, not md:contents, so later cells keep their columns", async () => {
    await lineAfterScan(/fee or correction/i);
    const cell = lineRow().querySelector("[data-qty-cell]")!;
    expect(cls(cell)).not.toContain("md:contents");
    expect(cls(cell)).toContain("md:block");
  });

  it("the trash is the last cell of the row, navy/60, and the row aligns to the top at md", async () => {
    await lineAfterScan(/fee or correction/i);
    const row = lineRow();
    const trash = within(row).getByTitle("Remove item");
    expect(cls(trash)).toContain("text-navy/60");
    expect(row.querySelector("[data-testid=line-total-amount]")!.nextElementSibling).toBe(trash);
    expect(cls(row)).toContain("md:items-start");
    expect(cls(row)).not.toContain("md:items-center");
  });

  it("the Other charge row uses the slim template with a 4 px gap", async () => {
    await lineAfterScan(/fee or correction/i);
    expect(cls(lineRow())).toEqual(
      expect.arrayContaining([
        "md:grid-cols-[minmax(140px,1fr)_56px_96px_64px_32px_72px_28px]",
        "md:gap-x-1",
      ]),
    );
  });

  it("a sale row carries no empty C-7 slots: item, qty, rate, amount, trash", async () => {
    await lineAfterScan(/^new invoice/i);
    expect(cls(lineRow())).toContain("md:grid-cols-[minmax(204px,1fr)_64px_90px_78px_32px]");
    const header = screen.getByText("Item details").parentElement!;
    expect(cls(header)).toContain("md:grid-cols-[minmax(204px,1fr)_64px_90px_78px_32px]");
    expect(header.children).toHaveLength(5);
    expect(screen.queryByLabelText("Line discount")).toBeNull();
  });
});

describe("W-1870 PR-10 Mac BETA: names and cost on a sale line", () => {
  it("below md the picked product's full name wraps on its own line (the input can only ellipsize)", async () => {
    await lineAfterScan(/^new invoice/i);
    const name = await screen.findByTestId("line-name-mobile");
    expect(name).toHaveAttribute("aria-hidden", "true");
    expect(cls(name)).toEqual(expect.arrayContaining(["md:hidden", "line-clamp-2"]));
    expect(name.getAttribute("data-name")).toBeTruthy(); // drawn by CSS, so the text is not a second DOM copy
    expect(name.textContent).toBe("");
  });

  it("at 390 the full name is a 2-line overlay inside the field, hidden while the input has focus", async () => {
    await lineAfterScan(/^new invoice/i);
    const name = await screen.findByTestId("line-name-mobile");
    expect(cls(name)).toEqual(
      expect.arrayContaining([
        "line-clamp-2",
        "pointer-events-none",
        "md:hidden",
        "group-focus-within:hidden",
      ]),
    );
    expect(name).toHaveAttribute("aria-hidden", "true");
    expect(cls(name)).toContain("right-[49px]"); // clear of the input's right border
    expect(cls(name.parentElement!)).toContain("group");
    expect(cls(name.parentElement!)).toContain("relative");
  });

  it("at 390 the cost shows once: the Avg cost field is hidden on a sale line (the cost/margin hint carries it)", async () => {
    const user = userEvent.setup();
    await lineAfterScan(/^new invoice/i);
    await user.click(screen.getByRole("button", { name: "Show cost" }));
    const field = screen
      .getAllByText("Avg cost")
      .map((e) => e.parentElement!)
      .find((p) => cls(p).includes("2xl:contents"))!;
    expect(cls(field)).toContain("max-md:hidden");
  });
});

describe("W-1870 PR-10 A6 polish (class checks)", () => {
  it('the Amount cell never wraps ("Not counted" at 78 px)', async () => {
    await lineAfterScan(/^new invoice/i);
    expect(cls(screen.getByTestId("line-total-amount"))).toContain("whitespace-nowrap");
  });

  it("the delivered-today pair is one row of two at 390, the date field takes the next row", async () => {
    await lineAfterScan(/^new invoice/i);
    const yes = screen.getByRole("button", { name: /yes, delivered today/i });
    expect(cls(yes.parentElement!)).toContain("max-md:grid-cols-2");
    const dateWrap = screen.getByText("Delivery date").parentElement!;
    expect(cls(dateWrap)).toContain("max-md:col-span-2");
  });

  it("the Line total sits on the card's field grid: a full row, label left and figure right", async () => {
    await lineAfterScan(/^new invoice/i);
    const lt = screen.getByTestId("line-total-mobile");
    expect(cls(lt)).toEqual(expect.arrayContaining(["max-md:col-span-full", "justify-between"]));
  });

  it("the Adjustment $ sits inside its field", async () => {
    await lineAfterScan(/^new invoice/i);
    const field = screen.getByPlaceholderText("0.00");
    expect(cls(field)).toContain("pl-5");
    const sign = field.parentElement!.querySelector("span[aria-hidden]")!;
    expect(sign.textContent).toBe("$");
    expect(cls(sign)).toContain("absolute");
  });
});

describe("W-1870 r2 round 2: the Other charge description keeps its room", () => {
  // The card widths the review measured, rebuilt from the old template (description + fixed columns + gaps).
  const CARD = { 1440: 626, 768: 657 } as const;
  const room = (width: number, avg: boolean) => {
    const cls = lineRowGrid(false, avg);
    const cols = /grid-cols-\[([^\]]+)\](?!.*grid-cols-\[)/.exec(cls)![1].split("_");
    const fixed = cols.slice(1).reduce((n, c) => n + parseInt(c, 10), 0);
    const gap = parseInt(/md:gap-x-(\d)/.exec(cls)![1], 10) * 4;
    return width - fixed - gap * (cols.length - 1);
  };

  it.each([false, true])(
    "the description gets >= 200 px at 1440 and >= 120 px at 768 (Avg cost %s)",
    (avg) => {
      expect(room(CARD[1440], avg)).toBeGreaterThanOrEqual(200);
      expect(room(CARD[768], avg)).toBeGreaterThanOrEqual(120);
    },
  );

  it("pins the templates (a sale row keeps the wide Rate column)", () => {
    expect(lineRowGrid(false, false)).toBe(
      "md:grid-cols-[minmax(140px,1fr)_56px_96px_64px_32px_72px_28px] md:gap-x-1",
    );
    expect(lineRowGrid(false, true)).toBe(
      "md:grid-cols-[minmax(140px,1fr)_56px_96px_64px_32px_72px_28px] md:gap-x-1 2xl:grid-cols-[minmax(140px,1fr)_48px_80px_64px_44px_24px_64px_24px]",
    );
    expect(lineRowGrid(true, false)).toBe("md:grid-cols-[minmax(204px,1fr)_64px_90px_78px_32px]");
  });
});

describe("W-1870 r2 round 4: Discount and Rate keep room for their digits", () => {
  const INPUT_PAD_X = 16; // px-2 on both sides of the money input

  it.each([false, true])(
    "Discount is >= 64 px and Rate leaves >= 58 px of text (Avg cost %s)",
    (avg) => {
      const cols = /grid-cols-\[([^\]]+)\](?!.*grid-cols-\[)/
        .exec(lineRowGrid(false, avg))![1]
        .split("_");
      const [rate, discount] = [parseInt(cols[2], 10), parseInt(cols[3], 10)];
      expect(discount).toBeGreaterThanOrEqual(64); // "100.00" is 42 px; 64 - 16 = 48 px of room
      expect(rate - INPUT_PAD_X).toBeGreaterThanOrEqual(58);
    },
  );
});

describe("W-1870 polish R5: at 390 the price aids get their own row", () => {
  beforeEach(() => jest.clearAllMocks());

  it("a sale line keeps Rate beside Qty (col-span-2) and puts the aids on a col-span-4 row below it", async () => {
    await lineAfterScan(/^new invoice/i);
    const history = await screen.findByRole("button", { name: /^price history: last/i });
    const aidsRow = history.parentElement!;
    const cell = aidsRow.parentElement!;
    const input = screen.getByLabelText("Unit price");
    expect(cls(cell)).toContain("max-md:contents");
    expect(cls(aidsRow)).toContain("max-md:col-span-4");
    expect(cls(input.parentElement!)).toContain("max-md:col-span-2");
    expect(aidsRow).not.toContainElement(input);
    expect(cls(lineRow().querySelector("[data-qty-cell]")!)).toContain("max-md:col-span-2");
  });

  it("a blank sale line's aids row is empty and hidden below md (no stray gap)", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <CostPage>
        <NewInvoicePage />
      </CostPage>,
    );
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    const row = screen.getByLabelText("Unit price").closest("[data-rate-cell]")!.children[1];
    expect(row).toBeEmptyDOMElement();
    expect(cls(row)).toContain("max-md:empty:hidden");
  });

  it("Alt+H from the Rate input still opens the history (the scope is the whole Rate cell)", async () => {
    await lineAfterScan(/^new invoice/i);
    await screen.findByRole("button", { name: /^price history: last/i });
    fireEvent.keyDown(screen.getByLabelText("Unit price"), {
      key: "h",
      code: "KeyH",
      altKey: true,
    });
    expect(await screen.findByRole("dialog", { name: "Price history" })).toBeInTheDocument();
  });

  it("an Other charge card keeps its Rate and Qty cells exactly as before (col-span-2, no contents)", async () => {
    await lineAfterScan(/fee or correction/i);
    const cell = screen.getByLabelText("Unit price").closest("[data-rate-cell]")!;
    expect(cls(cell)).toContain("max-md:col-span-2");
    expect(cls(cell)).not.toContain("max-md:contents");
    expect(cell.innerHTML).not.toContain("max-md:col-span-4");
    expect(cls(lineRow().querySelector("[data-qty-cell]")!)).toContain("max-md:col-span-2");
  });
});

describe("W-1870 PR-7: page rows", () => {
  beforeEach(() => jest.clearAllMocks());

  it("P1: the action bar carries the page's one Total; the line cards say none; the summary card repeats it from xl", async () => {
    await lineAfterScan(/^new invoice/i);
    // one Total per width: the bar's below xl, the summary card's from xl (the bar's hides there)
    expect(screen.queryAllByText(/^Total$/)).toHaveLength(1);
    expect(
      within(screen.getByTestId("invoice-action-bar")).getByText("Total amount"),
    ).toBeVisible();
  });

  it("P1: Total quantity shows once, in the totals under the lines; the summary card is large screens only", async () => {
    await lineAfterScan(/^new invoice/i);
    const qty = screen.getByText("Total quantity");
    expect(qty.closest("[data-testid=invoice-summary]")).toBeNull();
    const summary = screen.getByTestId("invoice-summary");
    expect(cls(summary)).toEqual(expect.arrayContaining(["hidden", "xl:block"]));
  });

  it.each([
    ["open", 240],
    ["collapsed", 64],
  ])(
    "P2: with the sidebar %s the action bar starts at the page (left %ipx), not under the rail",
    async (_state, left) => {
      const main = document.createElement("main");
      main.id = "main-content";
      main.getBoundingClientRect = () => ({ left }) as DOMRect;
      document.body.appendChild(main);
      try {
        await lineAfterScan(/^new invoice/i);
        expect(screen.getByTestId("invoice-action-bar").style.left).toBe(`${left}px`);
      } finally {
        main.remove();
      }
    },
  );

  it("PR-9 (Mac): the Drafts button has its place in the action bar, so it never floats over a line", async () => {
    await lineAfterScan(/^new invoice/i);
    expect(
      within(screen.getByTestId("invoice-action-bar")).getByTestId("draft-dock-slot"),
    ).toBeInTheDocument();
  });

  it("PR-9 (Mac): the bar stops where the scroller's content ends, not under its 15px scrollbar", async () => {
    const main = document.createElement("main");
    main.id = "main-content";
    main.getBoundingClientRect = () => ({ left: 240 }) as DOMRect;
    Object.defineProperty(main, "clientWidth", { value: window.innerWidth - 240 - 15 });
    document.body.appendChild(main);
    try {
      await lineAfterScan(/^new invoice/i);
      const bar = screen.getByTestId("invoice-action-bar");
      expect(bar.style.left).toBe("240px");
      expect(bar.style.right).toBe("15px");
    } finally {
      main.remove();
    }
  });

  it("PR-9 (Mac): the summary card at xl carries the Total (the bar's Total hides there), never a lone Subtotal", async () => {
    await lineAfterScan(/^new invoice/i);
    const summary = screen.getByTestId("invoice-summary");
    expect(within(summary).getByText("Total")).toBeVisible();
    const barTotal = within(screen.getByTestId("invoice-action-bar")).getByText("Total amount");
    expect(cls(barTotal.parentElement!)).toContain("xl:hidden");
  });

  it("PR-9 (seat B): the xl summary card is sticky, so the Total stays on screen on a long sale", async () => {
    await lineAfterScan(/^new invoice/i);
    expect(cls(screen.getByTestId("invoice-summary"))).toEqual(
      expect.arrayContaining(["xl:sticky", "xl:top-4", "xl:self-start"]),
    );
  });

  it("PR-9 (seat B): Show cost is 14px text and a 44px target below md", async () => {
    await lineAfterScan(/^new invoice/i);
    const toggle = screen.getByRole("button", { name: "Show cost" });
    expect(cls(toggle)).toEqual(expect.arrayContaining(["text-sm", "max-md:min-h-11"]));
    expect(cls(toggle)).not.toContain("text-xs");
  });

  it("P3: Reference / PO and Subject are one column at 390 and two from sm", async () => {
    await lineAfterScan(/^new invoice/i);
    const grid = screen.getByPlaceholderText(/e\.g\. PO-1234/).parentElement!.parentElement!;
    expect(cls(grid)).toEqual(expect.arrayContaining(["grid-cols-1", "sm:grid-cols-2"]));
    expect(cls(grid)).not.toContain("grid-cols-2");
  });

  it("P4: the sale date chip is field-shaped here, with a one-line helper", async () => {
    await lineAfterScan(/^new invoice/i);
    const chip = screen.getByTestId("counter-date-chip");
    expect(cls(chip)).toContain("rounded-lg");
    expect(cls(chip)).not.toContain("rounded-full");
    expect(screen.queryByText("Defaults to today.")).toBeNull(); // PR-10 A5: the chip already says Today
  });

  it("PR-10 A5: at xl each figure is shown once; the footer Subtotal and tax rows step aside for the summary card", async () => {
    await lineAfterScan(/^new invoice/i);
    const [footerRow, railRow] = screen.getAllByText("Subtotal").map((e) => e.parentElement!);
    expect(footerRow.closest("[data-testid=invoice-summary]")).toBeNull();
    expect(cls(footerRow)).toContain("xl:hidden");
    expect(railRow.closest("[data-testid=invoice-summary]")).not.toBeNull();
    expect(cls(railRow)).not.toContain("xl:hidden");
  });
});
