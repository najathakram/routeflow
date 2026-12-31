import * as React from "react";
import { act } from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { AddressAutocomplete } from "@/components/AddressAutocomplete";
import { CreditMemoForm } from "./credit-notes/_components/CreditMemoForm";
import CustomerDetailPage from "./customers/[id]/page";
import { StandingOrderModal } from "./customers/[id]/StandingOrderModal";
import { CustomerFormModal } from "./customers/_components/CustomerFormModal";
import PromotionsPage from "./promotions/page";

/**
 * W-2975: with a phone keyboard open these windows are taller than the screen, so each caps its height and scrolls
 * ONE body: Close and the main button stay outside it, and the list under a search field opens over the window.
 */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/customers/c1",
  useSearchParams: () => new URLSearchParams("tab=addresses"),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ...jest.requireActual("@/components/ReAuthProvider"),
  ReAuthProvider: ({ children }: any) => children,
  useReAuth: () => ({ requireReAuth: jest.fn() }),
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const LONG = "Acme Foods and Beverage Wholesale Distribution of Greater Springfield";
const parts = (street: string) => ({ street, city: "Austin", state: "TX", zip: "78701" });
const ANSWERS: [RegExp, unknown][] = [
  [
    /^\/public\/places/,
    {
      suggestions: ["1 Main St", "2 Main St"].map((s) => ({
        placeId: s,
        display: s,
        mainText: s,
        secondaryText: "Austin",
        addressParts: parts(s),
      })),
    },
  ],
  [
    /^\/products$/,
    {
      data: ["Acme Bag", "Acme Cup"].map((name, i) => ({
        id: `p${i}`,
        name,
        kind: "STANDARD",
        unit: "each",
        pricePerUnit: "4.00",
      })),
    },
  ],
  [
    /^\/customers$/,
    { data: [LONG, "Acme Two"].map((businessName, i) => ({ id: `c${i}`, businessName })) },
  ],
  [
    /^\/customers\/c1$/,
    {
      id: "c1",
      businessName: "Acme Foods",
      customerType: "BUSINESS",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "ACTIVE",
      pricingTier: 3,
      user: { status: "ACTIVE" },
      addresses: [],
    },
  ],
  [/^\/customers\/c1\/statement$/, { transactions: [], creditExposure: 0 }],
  [
    /^\/invoices\/i1$/,
    {
      id: "i1",
      items: [1, 2, 3, 4, 5, 6].map((n) => ({
        id: `l${n}`,
        description: `Acme line ${n}`,
        qty: "1",
        subtotal: "10.00",
      })),
    },
  ],
  [/^\/policies$/, { policies: [] }],
];

// jsdom has no Tailwind, so it cannot see the list's pointer-events-auto over the body's "none".
const TAP = { pointerEventsCheck: 0 };
const onClose = jest.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  onClose.mockReset();
  mockPost.mockReset().mockReturnValue(new Promise(() => {}));
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({ data: ANSWERS.find(([re]) => re.test(url))?.[1] ?? [] }),
  );
});

interface Row {
  name: string;
  open: () => Promise<void> | void;
  /** The main button; the credit memo's comes after its customer is picked. */
  main?: string;
  field?: RegExp;
  first?: RegExp;
  second?: string;
  /** What shows the second row was picked. */
  picked?: (dialog: HTMLElement) => void;
}

const street = (dialog: HTMLElement) =>
  expect(within(dialog).getByLabelText("Street")).toHaveValue("2 Main St");

const WINDOWS: Row[] = [
  {
    name: "New promotion",
    main: "Create promotion",
    open: () => {
      renderWithProviders(<PromotionsPage />);
      fireEvent.click(screen.getAllByRole("button", { name: "New promotion" })[0]);
    },
  },
  {
    name: "Add Address",
    main: "Save Address",
    field: /123 Main St/,
    first: /1 Main St/,
    second: "2 Main St",
    picked: street,
    open: async () => {
      renderWithProviders(<CustomerDetailPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Add Address" }));
    },
  },
  {
    name: "Add Customer",
    main: "Create Customer",
    field: /123 Main St/,
    first: /1 Main St/,
    second: "2 Main St",
    picked: street,
    open: () => void renderWithProviders(<CustomerFormModal isOpen onClose={onClose} mode="add" />),
  },
  {
    name: "Add Standing Order",
    main: "Create Standing Order",
    field: /Search products to add/,
    first: /Acme Bag/,
    second: "Acme Cup",
    picked: (dialog) => {
      expect(within(dialog).getByText("Acme Cup")).toBeInTheDocument();
      expect(within(dialog).getByPlaceholderText(/Search products to add/)).toHaveValue("");
    },
    open: () =>
      void renderWithProviders(<StandingOrderModal isOpen onClose={onClose} customerId="c1" />),
  },
  {
    name: "New credit memo",
    field: /Search by business name/,
    first: new RegExp(LONG),
    second: "Acme Two",
    picked: (dialog) => {
      expect(within(dialog).getByText("Acme Two")).toBeInTheDocument();
      expect(
        within(dialog).getByRole("button", { name: "Give credit" }).closest(".overflow-y-auto"),
      ).toBeNull();
    },
    open: () =>
      void renderWithProviders(<CreditMemoForm open onClose={onClose} onSuccess={jest.fn()} />),
  },
];
const LISTS = WINDOWS.filter((w) => w.field);

const openWindow = async (w: Row) => {
  await w.open();
  return screen.findByRole("dialog", { name: w.name });
};
const openList = async (w: Row) => {
  const user = userEvent.setup(TAP);
  const dialog = await openWindow(w);
  const field = within(dialog).getByPlaceholderText(w.field!);
  await user.type(field, "Acme");
  await screen.findByText(w.first!);
  return { user, dialog, field };
};

describe("windows on a phone with the keyboard open (W-2975)", () => {
  it.each(WINDOWS)("$name: one scrolling body, Close and the main button outside it", async (w) => {
    const dialog = await openWindow(w);
    expect(dialog.className).toContain(" max-h-[92vh]");
    expect(dialog.className).toContain("supports-[height:100dvh]:max-h-[92dvh]"); // clear of the browser's bars
    const body = dialog.querySelector(":scope > .overflow-y-auto") as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.innerHTML).not.toMatch(/max-h-\[\d+vh\]/); // two scroll boxes would nest
    for (const name of ["Close", ...(w.main ? [w.main] : [])]) {
      expect(body.contains(within(dialog).getByRole("button", { name }))).toBe(false);
    }
  });

  it.each(LISTS)("$name: the list opens over the window and a tap picks", async (w) => {
    const { user, dialog } = await openList(w);
    const list = screen.getByText(w.first!).closest("[data-anchored-list]") as HTMLElement;
    expect(list).not.toBeNull();
    expect(dialog.contains(list)).toBe(false);
    expect(list.getAttribute("data-anchored-owner")).toBe(dialog.id);
    await user.click(within(list).getByText(w.second!));
    await waitFor(() => w.picked!(dialog));
    expect(document.querySelector("[data-anchored-list]")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(LISTS)("$name: arrow keys and Enter pick", async (w) => {
    const { user, dialog } = await openList(w);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" }); // a short list scrolls to it
    await user.keyboard("{Enter}");
    await waitFor(() => w.picked!(dialog));
  });

  it.each(LISTS)("$name: Escape closes the list, not the window", async (w) => {
    const { user, dialog, field } = await openList(w);
    await user.keyboard("{Escape}");
    expect(screen.queryByText(w.first!)).toBeNull();
    expect(dialog).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(field).toHaveValue("Acme"); // what was typed stays
  });

  it.each(LISTS)("$name: Tab closes the list, so it never covers the next field", async (w) => {
    const { user, dialog } = await openList(w);
    await user.tab();
    expect(screen.queryByText(w.first!)).toBeNull();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it.each(WINDOWS)("$name: a stray tap beside it keeps it while it fills the screen", async (w) => {
    const dialog = await openWindow(w);
    const body = dialog.querySelector(":scope > .overflow-y-auto") ?? dialog;
    Object.defineProperty(dialog, "offsetWidth", { configurable: true, value: window.innerWidth });
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 900 });
    await new Promise((r) => setTimeout(r, 0)); // Radix listens for outside taps from the next task
    fireEvent.pointerDown(document.querySelector("[data-modal-overlay]")!);
    await new Promise((r) => setTimeout(r, 0));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: w.name })).toBe(dialog);
  });

  it.each(LISTS)("$name: a second Escape closes the window", async (w) => {
    const { user, dialog } = await openList(w);
    await user.keyboard("{Escape}{Escape}");
    if (w.name === "Add Address") await waitFor(() => expect(dialog).not.toBeInTheDocument());
    else expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(WINDOWS)("$name: a tap beside it closes it on a wide screen", async (w) => {
    const dialog = await openWindow(w);
    const body = dialog.querySelector(":scope > .overflow-y-auto")!;
    Object.defineProperty(dialog, "offsetWidth", { configurable: true, value: 512 });
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 900 });
    await new Promise((r) => setTimeout(r, 0)); // Radix listens for outside taps from the next task
    fireEvent.pointerDown(document.querySelector("[data-modal-overlay]")!);
    if (["New promotion", "Add Address"].includes(w.name))
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    else await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("Add Address: a street typed by hand is saved without a pick", async () => {
    mockPost.mockResolvedValue({ data: {} });
    const { user, dialog, field } = await openList(WINDOWS[1]);
    await user.clear(field);
    await user.type(field, "9 Acme Way");
    await user.type(within(dialog).getByLabelText("City"), "Austin");
    await user.type(within(dialog).getByPlaceholderText("TX"), "TX");
    await user.type(within(dialog).getByLabelText("ZIP Code"), "78701");
    await user.click(within(dialog).getByRole("button", { name: "Save Address" }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        "/customers/c1/addresses",
        expect.objectContaining({ line1: "9 Acme Way", city: "Austin" }),
      ),
    );
  });

  describe("credit memo, just an amount, for a 6-line invoice", () => {
    const openPane = async () => {
      const user = userEvent.setup(TAP);
      renderWithProviders(
        <CreditMemoForm
          open
          onClose={onClose}
          onSuccess={jest.fn()}
          customer={{ id: "c1", businessName: "Acme Foods", openBalance: 1 }}
          invoice={{ id: "i1", invoiceNumber: "INV-1" }}
          initialAmount={5}
        />,
      );
      await screen.findByText("Acme line 6");
      const cont = () => user.click(screen.getByRole("button", { name: "Continue" }));
      return { user, cont, why: () => screen.getByPlaceholderText("Reason for credit…") };
    };
    const centred = () =>
      jest
        .mocked(Element.prototype.scrollIntoView)
        .mock.instances.filter(
          (_, i) =>
            (jest.mocked(Element.prototype.scrollIntoView).mock.calls[i][0] as any)?.block ===
            "center",
        );

    it("every field the focus can land on has a name", async () => {
      const { user } = await openPane();
      expect(screen.getByRole("spinbutton", { name: "Amount ($)" })).toHaveValue(5);
      expect(screen.getByRole("textbox", { name: "Why?" })).toBeInTheDocument();
      // a date field has no ARIA role to ask by
      expect(screen.getByLabelText("Expires (optional)")).toHaveAttribute("type", "date");
      await user.click(screen.getAllByRole("checkbox")[1]);
      expect(screen.getByRole("spinbutton", { name: "Amount for Acme line 2" })).toBeEnabled();
    });

    it("Continue with no reason moves to Why?", async () => {
      const { user, cont, why } = await openPane();
      await user.click(screen.getAllByRole("checkbox")[0]);
      await cont();
      await waitFor(() => expect(document.activeElement).toBe(why()));
      expect(centred()).toContain(why());
      expect(screen.getByText("Reason is required.")).toBeInTheDocument();
    });

    it("Continue with a wrong line amount moves to that line, and says so there", async () => {
      const { user, cont } = await openPane();
      await user.click(screen.getAllByRole("checkbox")[1]);
      const amount = screen.getAllByRole("spinbutton")[1];
      await user.clear(amount);
      await user.type(amount, "11");
      await cont();
      await waitFor(() => expect(document.activeElement).toBe(amount));
      expect(centred()).toContain(amount);
      expect(screen.getByText("A line credit can't exceed its line total.").parentElement).toBe(
        screen.getByText("Acme line 2").parentElement!.parentElement,
      );
    });

    it("the confirm question, then a refused Give credit, come into view", async () => {
      mockPost.mockRejectedValue({ response: { status: 400, data: { message: "No" } } });
      const { user, cont, why } = await openPane();
      await user.type(why(), "Short");
      await cont();
      const ask = await screen.findByText(/^Give Acme Foods \$5\.00 credit/);
      expect(centred()).toContain(ask.parentElement);
      expect(ask.parentElement).toContainElement(screen.getByText(/This is more than Acme Foods/));
      await user.click(screen.getByRole("button", { name: "Give credit" }));
      const refusal = await screen.findByRole("alert");
      expect(centred()).toContain(refusal);
    });
  });

  it("credit memo: a search with no match says so over the window", async () => {
    ANSWERS.unshift([/^\/customers$/, { data: [] }]);
    try {
      const user = userEvent.setup(TAP);
      const dialog = await openWindow(WINDOWS[4]);
      await user.type(within(dialog).getByPlaceholderText(WINDOWS[4].field!), "Zed");
      const none = await screen.findByText("No customers found.");
      expect(none.closest("[data-anchored-list]")).not.toBeNull();
    } finally {
      ANSWERS.shift();
    }
  });

  it("credit memo, just an amount: Continue and Give credit stick to the foot of the scrolling part", async () => {
    const user = userEvent.setup(TAP);
    renderWithProviders(
      <CreditMemoForm
        open
        onClose={onClose}
        onSuccess={jest.fn()}
        customer={{ id: "c1", businessName: "Acme Foods" }}
        initialAmount={5}
        initialReason="Short"
      />,
    );
    const next = await screen.findByRole("button", { name: "Continue" });
    expect(next.parentElement).toHaveClass("sticky", "bottom-0", "bg-white");
    await user.click(next);
    const give = await screen.findByRole("button", { name: "Give credit" });
    expect(give.parentElement).toHaveClass("sticky", "bottom-0", "bg-white");
  });

  it("an address answer that lands after the field was left does not open over the next field", async () => {
    let answer = (_: unknown) => {};
    mockGet.mockReturnValue(new Promise((r) => (answer = r)));
    const user = userEvent.setup(TAP);
    renderWithProviders(
      <AddressAutocomplete value="1 Main" onChange={jest.fn()} onAddressSelect={jest.fn()} />,
    );
    await user.type(screen.getByRole("combobox"), "S");
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith(expect.stringContaining("/places/")));
    await user.tab();
    await act(async () => answer({ data: ANSWERS[0][1] }));
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.click(screen.getByRole("combobox"));
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
  });

  it("the address list outside a window (settings, suppliers, routes) still picks with a tap", async () => {
    const user = userEvent.setup(TAP);
    const onAddressSelect = jest.fn();
    const Page = () => {
      const [v, setV] = React.useState("");
      return <AddressAutocomplete value={v} onChange={setV} onAddressSelect={onAddressSelect} />;
    };
    renderWithProviders(<Page />);
    await user.type(screen.getByRole("combobox"), "Main");
    await user.click(await screen.findByText("2 Main St"));
    expect(onAddressSelect).toHaveBeenCalledWith(parts("2 Main St"));
  });
});
