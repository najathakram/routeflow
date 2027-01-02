import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { setWideViewport } from "@/test-utils/viewport";
import ProductsPage from "./page";

setWideViewport();

// As Next 15 does: it marks every history entry with `__NA`, and a write that carries the mark is taken for its own,
// so useSearchParams never hears of it.
let mockQuery = "";
// a page change on its way: Next holds the old page until the promise ends, and a heard write cancels it
let mockHold: Promise<void> | null = null;
let mockCancelled = false;
const replaceState = window.history.replaceState;
window.history.replaceState = function (state, unused, url) {
  replaceState.call(this, { ...state, __NA: true }, unused, url);
  if (state?.__NA) return;
  mockCancelled = !!mockHold;
  mockQuery = window.location.search;
  window.dispatchEvent(new Event("address"));
};

// W-4027: the list shows main products; their variants open under them and can do what a row could do.

const mockPush = jest.fn();
const mockSave = jest.fn();
const mockDelete = jest.fn();
let mockParams: any;
let mockRows: any[] = [];
let mockMeta: any;
let mockLimited = false;
let mockSections: object[] | undefined;
let mockPrefs: Record<string, string> = {};
const mockCreate = jest.fn();
const mockMatching = jest.fn();

jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => {
    const { startTransition, use, useState } = jest.requireActual("react");
    const [hold, setHold] = useState(null);
    if (hold) use(hold);
    return {
      push: mockPush,
      replace: (url: string) =>
        mockHold
          ? startTransition(() => setHold(mockHold))
          : window.history.replaceState(null, "", url),
    };
  },
  usePathname: () => "/products",
  useSearchParams: () => {
    const { useMemo, useSyncExternalStore } = jest.requireActual("react");
    const query = useSyncExternalStore(
      (draw: () => void) => {
        window.addEventListener("address", draw);
        return () => window.removeEventListener("address", draw);
      },
      () => mockQuery,
    );
    return useMemo(() => new URLSearchParams(query), [query]);
  },
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/staff-access", () => ({
  ...jest.requireActual("@/lib/staff-access"),
  useStaffAccess: () => ({ limited: mockLimited }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: (params: any) => {
    mockParams = params;
    return { data: { data: mockRows, meta: mockMeta }, isLoading: false, isError: false };
  },
  useProductCategories: () => ({ data: undefined }),
  useUpdateProduct: () => ({ mutate: jest.fn(), mutateAsync: mockSave, isPending: false }),
  useBulkDeleteProducts: () => ({ mutate: jest.fn(), mutateAsync: mockDelete, isPending: false }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: undefined }) }));
jest.mock("@/lib/api/tracked-categories", () => {
  const data: never[] = []; // one array, as the query cache gives: a new one each time redraws every cell
  return { useTrackedCategories: () => ({ data: mockSections ?? data }) };
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (path: string) =>
      Promise.resolve({ data: path === "/users/me/preferences" ? mockPrefs : {} }),
    patch: () => Promise.resolve({ data: {} }),
  },
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
jest.mock("@/components/ProductCreateModal", () => ({
  ProductCreateModal: (props: any) => {
    mockCreate(props.defaultParentId);
    return null;
  },
}));
jest.mock("@/components/GroupAsVariantsModal", () => ({ GroupAsVariantsModal: () => null }));
jest.mock("@/components/AssignToSectionModal", () => ({ AssignToSectionModal: () => null }));
jest.mock("@/components/family/NewFamilyButton", () => ({ NewFamilyButton: () => null }));
jest.mock("@/components/restrictions/RestrictMenu", () => ({ RestrictMenu: () => null }));
jest.mock("@/components/restrictions/SelectAllMatching", () => ({
  SelectAllMatching: (props: any) => {
    mockMatching(props);
    return <button onClick={() => props.setSelected(new Set(["f1", "v1", "v2"]))}>Matching</button>;
  },
}));
jest.mock("./_components/ProductsExportButton", () => ({
  ProductsExportButton: ({ total }: { total: number }) => <div>Export {total}</div>,
}));

const P = (id: string, name: string, more: object = {}) => ({
  id,
  name,
  sku: `SKU-${id}`,
  unit: "each",
  pricePerUnit: "9",
  priceTier2: "0",
  priceTier3: "0",
  priceTier4: "0",
  priceTier5: "0",
  isActive: true,
  currentStock: 10,
  matches: true,
  variants: [],
  ...more,
});
const V = (id: string, flavor: string, more: object = {}) =>
  P(id, flavor, { parentProductId: "f1", variantName: flavor, variants: undefined, ...more });
const FAMILY = (main: object = {}, v1: object = {}, v2: object = {}) =>
  P("f1", "Acme Wraps", {
    kind: "FAMILY",
    variants: [V("v1", "Mint", { pricePerUnit: "13", ...v1 }), V("v2", "Grape", v2)],
    ...main,
  });

const start = async (view?: "table") => {
  const user = userEvent.setup();
  renderWithProviders(<ProductsPage />);
  if (view) await user.click(screen.getByRole("button", { name: "Table view" }));
  return user;
};
const names = () =>
  Array.from(document.querySelectorAll("tbody tr")).map(
    (r) => /Acme (Wraps - Mint|Wraps - Grape|Wraps|Cola)/.exec(r.textContent ?? "")?.[0],
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockHold = null;
  mockSections = undefined;
  window.history.replaceState(null, "", "/products");
  mockLimited = false;
  mockPrefs = {};
  mockRows = [P("s1", "Acme Cola"), FAMILY()];
  mockMeta = { total: 2, page: 1, limit: 50, totalPages: 1, products: 4 };
  mockSave.mockResolvedValue({});
  mockDelete.mockResolvedValue({ deleted: 1, softDeleted: 0, skipped: [] });
});

describe("main products with their variants (W-4027)", () => {
  it("asks for main products; the head and the export still count every product", async () => {
    await start();
    expect(mockParams.topLevel).toBe(true);
    expect(screen.getByText(/^4 SKUs across/)).toBeInTheDocument();
    expect(screen.getByText("Export 4")).toBeInTheDocument();
  });

  it.each(["table", undefined] as const)(
    "view %s: a row opens, shows its variants, closes",
    async (view) => {
      const user = await start(view);
      expect(screen.queryByText("Acme Wraps - Mint")).toBeNull();
      const toggle = screen.getByRole("button", { name: "2 variants in Acme Wraps" });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle.className).toContain("min-h-[44px]");
      await user.click(toggle);
      expect(screen.getByRole("link", { name: "Acme Wraps - Mint" })).toHaveAttribute(
        "href",
        "/products/v1",
      );
      expect(screen.getAllByText(/SKU-v1/)[0]).toBeVisible();
      expect(screen.getByText(/\$13\.00/)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "2 variants in Acme Wraps" }));
      expect(screen.queryByText("Acme Wraps - Mint")).toBeNull();
      expect(mockPush).not.toHaveBeenCalled();
    },
  );

  // [what the filters matched: main, mint, grape] -> open by itself, label; an open one shows its matches
  it.each([
    [true, true, true, false, "2 variants"],
    [true, false, false, false, "2 variants"],
    [false, true, false, true, "2 variants, 1 matches"],
    [true, true, false, true, "2 variants, 1 matches"],
    [false, true, true, true, "2 variants"],
  ])("main %s, mint %s, grape %s: open %s", async (main, mint, grape, open, label) => {
    mockRows = [FAMILY({ matches: main }, { matches: mint }, { matches: grape })];
    await start("table");
    expect(screen.getByRole("button", { name: `${label} in Acme Wraps` })).toHaveAttribute(
      "aria-expanded",
      String(open),
    );
    expect(names()).toEqual([
      "Acme Wraps",
      ...(open && mint ? ["Acme Wraps - Mint"] : []),
      ...(open && grape ? ["Acme Wraps - Grape"] : []),
    ]);
  });

  describe("a search that matches one flavor of each family", () => {
    const FLAVORS = ["Mint", "Grape", "Plum", "Lime", "Peach", "Berry", "Melon", "Cherry", "Mango"];
    const family = (n: number) =>
      P(`f${n}`, `Acme Pack ${n}`, {
        kind: "FAMILY",
        matches: false,
        variants: [...FLAVORS, "Apple"].map((flavor, i) =>
          V(`f${n}-${i}`, flavor, {
            parentProductId: `f${n}`,
            matches: i === 0,
            pricePerUnit: String(20 - i),
          }),
        ),
      });
    const ids = (view?: string) =>
      Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/products/f"]'))
        .map((a) => a.getAttribute("href")!.split("/").pop()!)
        .filter((id, i, all) => view !== "once" || all.indexOf(id) === i);
    const all = (n: number) => `Show all 10 variants in Acme Pack ${n}`;

    it("30 families of 10: 30 main products and 30 matches in view", async () => {
      mockRows = Array.from({ length: 30 }, (_, i) => family(i + 1));
      await start("table");
      expect(document.querySelectorAll("tbody tr")).toHaveLength(60);
      expect(screen.getAllByText(/ - Mint$/)).toHaveLength(30);
      expect(screen.queryByText(/ - Grape$/)).toBeNull();
    });

    it("the cards show the same 60", async () => {
      mockRows = Array.from({ length: 30 }, (_, i) => family(i + 1));
      await start();
      expect(ids("once")).toHaveLength(60);
    });

    it("Show all shows every variant of that family; the count button closes it; Back keeps both", async () => {
      mockRows = [family(1), family(2)];
      const user = userEvent.setup();
      let page = renderWithProviders(<ProductsPage />);
      const again = () => {
        page.unmount();
        page = renderWithProviders(<ProductsPage />);
      };
      await user.click(screen.getByRole("button", { name: "Table view" }));
      const button = screen.getByRole("button", { name: all(1) });
      expect(button.className).toContain("min-h-[44px]");
      button.focus();
      await user.keyboard("{Enter}");
      expect(document.querySelectorAll("tbody tr")).toHaveLength(11 + 2);
      expect(screen.queryByRole("button", { name: all(1) })).toBeNull();
      const count = () =>
        screen.getByRole("button", { name: "10 variants, 1 matches in Acme Pack 1" });
      await waitFor(() => expect(count()).toHaveFocus()); // its button is gone: the next one in the row
      again();
      expect(ids("once")).toHaveLength(11 + 2);
      await user.click(count());
      expect(ids("once")).toHaveLength(1 + 2);
      again();
      expect(ids("once")).toHaveLength(1 + 2);
      await user.click(count());
      expect(ids("once")).toHaveLength(11 + 2);
    });

    it("the count button closes a row that opened by itself", async () => {
      mockRows = [family(1)];
      const user = await start("table");
      await user.click(screen.getByRole("button", { name: /^10 variants/ }));
      expect(document.querySelectorAll("tbody tr")).toHaveLength(1);
      expect(screen.queryByRole("button", { name: all(1) })).toBeNull();
    });

    it("a sort orders the matches alone", async () => {
      mockRows = [family(1)];
      mockRows[0].variants[9].matches = true;
      const user = await start("table");
      const order = () => screen.getAllByText(/ - (Mint|Apple)$/).map((e) => e.textContent);
      const price = screen.getByRole("columnheader", { name: "Price" });
      await user.click(price);
      const one = order();
      await user.click(price);
      expect([one, order()].sort()).toEqual([
        ["Acme Pack 1 - Apple", "Acme Pack 1 - Mint"],
        ["Acme Pack 1 - Mint", "Acme Pack 1 - Apple"],
      ]);
      expect(document.querySelectorAll("tbody tr")).toHaveLength(3);
    });

    it("Select all ticks the matches; a ticked variant that is no match stays in view", async () => {
      mockRows = [FAMILY({ matches: false }, {}, { matches: false })];
      const user = await start("table");
      await user.click(screen.getByRole("button", { name: "Select" }));
      expect(mockMatching.mock.lastCall[0].pageIds).toEqual(["v1"]);
      expect(names()).toEqual(["Acme Wraps", "Acme Wraps - Mint"]);
      await user.click(screen.getByRole("button", { name: "Matching" })); // ticks f1, v1 and v2
      expect(names()).toEqual(["Acme Wraps", "Acme Wraps - Mint", "Acme Wraps - Grape"]);
    });
  });

  it("Products in the menu closes the rows, and a later Back agrees with the address", async () => {
    const user = await start("table");
    await user.click(screen.getByRole("button", { name: /^2 variants/ }));
    expect(names()).toHaveLength(4);
    act(() => window.history.replaceState(null, "", "/products"));
    expect(names()).toHaveLength(2);
    act(() => window.history.replaceState(null, "", "/products?open=f1"));
    expect(names()).toHaveLength(4);
  });

  it("the keyboard opens and closes a row and stays on its button", async () => {
    const user = await start("table");
    const toggle = () => screen.getByRole("button", { name: "2 variants in Acme Wraps" });
    toggle().focus();
    for (const rows of [4, 2]) {
      await user.keyboard("{Enter}");
      expect(names()).toHaveLength(rows);
      await waitFor(() => expect(toggle()).toHaveFocus());
    }
  });

  it("focus stays on the button when the table is drawn again later, also after Show all", async () => {
    mockRows = [FAMILY({ matches: false }, {}, { matches: false })];
    const user = await start("table");
    const toggle = () => screen.getByRole("button", { name: /^2 variants/ });
    const redraw = (x: number) =>
      act(() => window.history.replaceState(null, "", `${window.location.search || "?"}&x=${x}`));
    await user.click(screen.getByRole("button", { name: /^Show all 2/ }));
    await waitFor(() => expect(toggle()).toHaveFocus());
    const old = toggle();
    redraw(1);
    expect(old).not.toBeInTheDocument(); // the table made a new button
    expect(toggle()).toHaveFocus();
    await user.click(document.body); // the person left it: a later draw takes nothing back
    redraw(2);
    expect(toggle()).not.toHaveFocus();
  });

  it.each(["Next", /^Regulated/])(
    "a row opened while %s is on its way doesn't cancel it",
    async (name) => {
      mockSections = [{ id: "s1", name: "Acme Vapes", active: true, productCount: 2 }];
      mockMeta = { total: 250, page: 1, limit: 50, totalPages: 5, products: 400 };
      const user = userEvent.setup();
      renderWithProviders(<ProductsPage />);
      let land = () => {};
      mockHold = new Promise((done) => (land = done));
      await user.click(screen.getByRole("button", { name }));
      await user.click(screen.getByRole("button", { name: /^2 variants/ }));
      expect(screen.getByText("Acme Wraps - Mint")).toBeInTheDocument();
      expect(mockCancelled).toBe(false);
      await act(async () => land()); // a page change left open would hold the next test's
    },
  );

  describe("Back from a product", () => {
    const toggle = () => screen.getByRole("button", { name: /^2 variants/ });
    const openOnPage3 = async () => {
      window.history.replaceState(null, "", "/products?page=3");
      mockMeta = { total: 250, page: 3, limit: 50, totalPages: 5, products: 400 };
      const user = userEvent.setup();
      const first = renderWithProviders(<ProductsPage />);
      await user.click(toggle());
      expect(screen.getByText("Acme Wraps - Mint")).toBeInTheDocument();
      return { user, first };
    };

    it("the opened family is still open, on the same page", async () => {
      const { user, first } = await openOnPage3();
      first.unmount();
      const second = renderWithProviders(<ProductsPage />);
      expect(mockParams.page).toBe(3);
      expect(screen.getByText("Acme Wraps - Mint")).toBeInTheDocument();
      // closed by hand stays closed too
      await user.click(toggle());
      second.unmount();
      renderWithProviders(<ProductsPage />);
      expect(screen.queryByText("Acme Wraps - Mint")).toBeNull();
    });

    it("after a search is typed and cleared, opening a row stays on the page that is shown", async () => {
      window.history.replaceState(null, "", "/products?page=3");
      mockMeta = { total: 250, page: 3, limit: 50, totalPages: 5, products: 400 };
      const user = userEvent.setup();
      renderWithProviders(<ProductsPage />);
      const box = screen.getByPlaceholderText(/^Name, SKU/);
      await user.type(box, "acme");
      await waitFor(() => expect(mockParams).toMatchObject({ search: "acme", page: 1 }));
      await user.clear(box);
      // drawn first, written to the address a moment later
      await waitFor(() => expect([mockParams.page, window.location.search]).toEqual([3, ""]));
      await user.click(toggle());
      expect(screen.getByText("Acme Wraps - Mint")).toBeInTheDocument();
      expect(mockParams.page).toBe(3);
      expect(window.location.search).toBe("?page=3&open=f1");
    });

    it("a row that opens by itself stays closed when it was closed by hand", async () => {
      mockRows = [FAMILY({ matches: false }, {}, { matches: false })];
      const user = userEvent.setup();
      const first = renderWithProviders(<ProductsPage />);
      await user.click(toggle());
      first.unmount();
      renderWithProviders(<ProductsPage />);
      expect(toggle()).toHaveAttribute("aria-expanded", "false");
    });

    it("a saved page size that arrives late is no change; choosing another one is", async () => {
      mockPrefs = { "list.products.pageSize": "100" };
      window.history.replaceState(null, "", "/products?page=3&open=f1");
      mockMeta = { total: 450, page: 3, limit: 100, totalPages: 5, products: 900 };
      const user = userEvent.setup();
      renderWithProviders(<ProductsPage />);
      expect(mockParams.limit).toBe(50); // the settings are still on their way
      await waitFor(() => expect(mockParams.limit).toBe(100));
      expect(window.location.search).toBe("?page=3&open=f1");
      expect(mockParams.page).toBe(3);
      expect(screen.getByText("Acme Wraps - Mint")).toBeInTheDocument();
      await user.selectOptions(screen.getByRole("combobox", { name: /Rows per page/ }), "20");
      expect(mockParams).toMatchObject({ page: 1, limit: 20 });
      expect(window.location.search).toBe("");
      expect(screen.queryByText("Acme Wraps - Mint")).toBeNull();
    });

    it.each(["page", "stock", "search"])(
      "a new %s closes it, and Back keeps it closed",
      async (by) => {
        const { user, first } = await openOnPage3();
        if (by === "page") await user.click(screen.getByRole("button", { name: "Next" }));
        if (by === "stock") await user.click(screen.getByRole("radio", { name: "Low stock" }));
        if (by === "search") await user.type(screen.getByPlaceholderText(/^Name, SKU/), "acme");
        await waitFor(() => expect(mockParams.page).toBe(by === "page" ? 4 : 1));
        await waitFor(() => expect(screen.queryByText("Acme Wraps - Mint")).toBeNull());
        first.unmount();
        renderWithProviders(<ProductsPage />);
        expect(screen.queryByText("Acme Wraps - Mint")).toBeNull();
      },
    );
  });

  it("a sort keeps the variants under their main product", async () => {
    const user = await start("table");
    await user.click(screen.getByRole("button", { name: "2 variants in Acme Wraps" }));
    const price = screen.getByRole("columnheader", { name: "Price" });
    await user.click(price);
    const one = names();
    await user.click(price);
    for (const order of [one, names()]) {
      const at = order.indexOf("Acme Wraps");
      expect(order.slice(at + 1, at + 3).sort()).toEqual([
        "Acme Wraps - Grape",
        "Acme Wraps - Mint",
      ]);
      expect(order).toHaveLength(4);
    }
  });

  it("a variant's price edit moves its own tiers by the ladder rule", async () => {
    mockRows = [FAMILY({}, { priceTier2: "13" })];
    const user = await start("table");
    await user.click(screen.getByRole("button", { name: "2 variants in Acme Wraps" }));
    const row = screen.getByRole("row", { name: /Wraps - Mint/ });
    await user.click(within(row).getByTitle("Edit price"));
    const box = screen.getByDisplayValue("13.00");
    fireEvent.change(box, { target: { value: "15" } });
    await user.type(screen.getByDisplayValue("15"), "{Enter}");
    await waitFor(() => expect(mockSave).toHaveBeenCalled());
    expect(mockSave.mock.calls[0][0]).toMatchObject({ id: "v1", pricePerUnit: "15.00" });
    expect(Number(mockSave.mock.calls[0][0].priceTier2)).toBe(15);
  });

  describe("ticks", () => {
    const ticks = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole("button", { name: /^Delete \d+ item/ }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(mockDelete).toHaveBeenCalled());
      return mockDelete.mock.calls[0][0];
    };

    it("Select all with a closed row takes the main product, not its variants, and says so", async () => {
      const user = await start("table");
      await user.click(screen.getByRole("button", { name: "Select" }));
      expect(screen.getByText(/A tick is for one product/)).toBeInTheDocument();
      await user.click(screen.getByLabelText("Select all"));
      expect(await ticks(user)).toEqual(["s1", "f1"]);
    });

    it("Select all after a search that matched one variant takes that variant alone", async () => {
      mockRows = [FAMILY({ matches: false }, {}, { matches: false })];
      const user = await start("table");
      await user.click(screen.getByRole("button", { name: "Select" }));
      await user.click(screen.getByLabelText("Select all"));
      expect(await ticks(user)).toEqual(["v1"]);
    });

    it("Select all matching shows every variant it ticked, and the row can't close on them", async () => {
      const user = await start("table");
      await user.click(screen.getByRole("button", { name: "Select" }));
      expect(mockMatching.mock.lastCall[0]).toMatchObject({ total: 4, pageIds: ["s1", "f1"] });
      expect(mockMatching.mock.lastCall[0].filters).not.toHaveProperty("topLevel");
      await user.click(screen.getByRole("button", { name: "Matching" }));
      expect(names()).toHaveLength(4);
      const toggle = screen.getByRole("button", { name: "2 variants in Acme Wraps" });
      expect(toggle).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByText("Untick the variants to close this")).toBeVisible();
      expect(toggle).toHaveAccessibleDescription("Untick the variants to close this");
      await user.click(toggle);
      expect(names()).toHaveLength(4);
      expect(await ticks(user)).toEqual(["f1", "v1", "v2"]);
    });
  });

  it("Add variant in the table opens the new product form under that main product", async () => {
    const user = await start("table");
    await user.click(screen.getByRole("button", { name: "Add variant to Acme Wraps" }));
    expect(mockCreate).toHaveBeenLastCalledWith("f1");
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("a look-only person opens variants and adds nothing", async () => {
    mockLimited = true;
    await start("table");
    expect(screen.getByRole("button", { name: "2 variants in Acme Wraps" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add variant to Acme Wraps" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Find product families" })).toBeNull();
  });

  it("an empty family can get its first variant; a single product shows neither button", async () => {
    mockRows = [P("s1", "Acme Cola"), FAMILY({ variants: [] })];
    await start("table");
    expect(screen.getAllByRole("button", { name: "Add variant to Acme Wraps" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /\d variant/ })).toBeNull();
  });

  it("Find product families opens the card in Settings", async () => {
    await start();
    expect(screen.getByRole("link", { name: "Find product families" })).toHaveAttribute(
      "href",
      "/settings?tab=invoicing#product-totals",
    );
  });
});
