import * as React from "react";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import {
  changeProductLines,
  parseProductLines,
  summarizeByProduct,
  type ProductLine,
} from "@routeflow/pricing";
import { rateLimit } from "@/lib/api/product-family-links";
import { ProductTotalsCard } from "./ProductTotalsCard";

// W-2719: RouteFlow finds the product lines, the business adds them in one tap, on the Total by product card.

const product = (name: string, pricePerUnit = "10.00", unitsPerBox = 5) => ({
  id: name,
  name,
  pricePerUnit,
  unitsPerBox,
  isActive: true,
  parentProductId: null,
  parent: null,
});
const KITS = ["Mango", "Lime", "Grape"].map((f) => product(`Acme Kit 30K ${f} 5-CT`));
const SCENTS = ["Rose", "Oud", "Musk"].map((f) => product(`Acme Scent - ${f}`));
const CUPS = ["Red", "Blue", "Gray"].map((f) => product(`Acme Cup 5oz ${f}`));
const names = (products: Array<{ name: string }>) => products.map((p) => p.name).sort();
const saved = (name: string, ...products: string[]): ProductLine => ({ name, products });
const KIT = "Acme Kit 30K 5CT";

let mockLines: ProductLine[] = [];
const mockChange = (on: ProductLine[], off: string[]) =>
  parseProductLines(changeProductLines(JSON.stringify(mockLines), on, off));
let mockProducts: unknown[] = [];
let mockSaveFails = false;
let mockError: unknown;
let mockReadFails = false;
let mockHold: Promise<void> | undefined;
const mockPatch = jest.fn();
const mockGet = jest.fn();
/** As the real one: a message has an id, and its Undo works until it is closed. */
let mockToastId = 0; // never reused: the card remembers the last one across tests too
const mockToast = jest.fn(
  (_message: { title: string; action?: { label: string; onClick: () => void } }): string =>
    String(++mockToastId),
);
const mockDismiss = jest.fn();
const openUndos = () =>
  mockToast.mock.calls.flatMap(([{ action }], i) =>
    action && !mockDismiss.mock.calls.some(([id]) => id === mockToast.mock.results[i].value)
      ? [action]
      : [],
  );

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast, dismiss: mockDismiss }),
}));
/** W-3743: without the Catalog right the card adds lines as names, as before; with it, it makes families. */
let mockDenied: string[] = [];
let mockPending = false;
let mockReadFailed = false;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: mockPending }),
  usePermissionsReadFailed: () => mockReadFailed,
}));
const mockPost = jest.fn();
let mockLast: unknown = null;
let mockLastFails = false;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    post: async (url: string, body: unknown) => ({ data: await mockPost(url, body) }),
    get: async (url: string, cfg?: unknown) => {
      mockGet(url, cfg);
      if (url === "/products/family-links/last") {
        if (mockLastFails) throw new Error("Network Error");
        return { data: { last: mockLast } };
      }
      if (url !== "/products")
        return { data: { productTotalsPlaces: ["invoices"], productLines: mockLines } };
      if (mockReadFails) throw new Error("down");
      return { data: { data: mockProducts } };
    },
    // the server's own rule: lines added and taken off, the rest of its list as it stands
    patch: async (
      url: string,
      body: { productLinesOn?: ProductLine[]; productLinesOff?: string[] },
    ) => {
      mockPatch(url, body);
      await mockHold;
      if (mockSaveFails) throw new Error("down");
      if (mockError) throw mockError;
      mockLines = mockChange(body.productLinesOn ?? [], body.productLinesOff ?? []);
      return { data: { productTotalsPlaces: ["invoices"], productLines: mockLines } };
    },
  },
}));

beforeEach(() => {
  mockLines = [];
  mockDenied = ["CATALOG"];
  mockPending = mockReadFailed = false;
  mockLast = null;
  mockLastFails = false;
  mockProducts = [...KITS, ...SCENTS, product("Acme Tray")];
  mockSaveFails = mockReadFails = false;
  mockHold = mockError = undefined;
  [mockPatch, mockGet, mockToast, mockDismiss].forEach((m) => m.mockClear());
});

const box = (name: string | RegExp) => screen.getByRole("checkbox", { name });
/** Add stands above and below the lines: this is the one below. */
const button = (name: string) =>
  name.startsWith("Add ")
    ? screen.getAllByRole("button", { name }).at(-1)!
    : screen.getByRole("button", { name });
/** The products of a line, as they stand under it. */
const list = (text: string | RegExp) =>
  screen.getByText(
    (_, el) =>
      el?.tagName === "P" &&
      (typeof text === "string" ? el.textContent === text : text.test(el.textContent!)),
  );
/** Beside both Add buttons: this is the one below. */
const undo = () => screen.queryAllByRole("button", { name: /^Undo/ }).at(-1) ?? null;
const catalogReads = () => mockGet.mock.calls.filter(([url]) => url === "/products");
const start = () => renderWithProviders(<ProductTotalsCard />);
const find = async () => {
  const card = start();
  const what = mockDenied.length || mockPending || mockReadFailed ? "lines" : "families";
  await userEvent.click(await screen.findByRole("button", { name: `Find product ${what}` }));
  return card;
};
/** Ticks every line without a note. */
const tickAll = async () =>
  userEvent.click(await screen.findByRole("button", { name: "Tick all" }));
/** "Added" starts closed: its boxes show once it is opened. */
const openAdded = async (text: string) => {
  const summary = await screen.findByText(text);
  expect(summary.tagName).toBe("SUMMARY");
  expect(summary.parentElement).not.toHaveAttribute("open");
  await userEvent.click(summary);
};

/** Gives a saved line another name, by keyboard; "added" is open. */
const rename = async (from: string, to: string) => {
  const field = screen.queryByRole("textbox", { name: `New name for ${from}` });
  if (!field)
    await userEvent.click(screen.getByText((_, el) => el?.textContent === `Rename ${from}`));
  const name = screen.getByRole("textbox", { name: `New name for ${from}` });
  await userEvent.clear(name);
  await userEvent.type(name, `${to}{Enter}`);
};

describe("ProductLinesPicker (W-2719)", () => {
  it("reads the catalog only when asked, and shows every product of a line without a click", async () => {
    start();
    const ask = await screen.findByRole("button", { name: "Find product lines" });
    expect(catalogReads()).toHaveLength(0);
    await userEvent.click(ask);
    expect(await screen.findByRole("checkbox", { name: `${KIT} 3 products` })).toBeVisible();
    expect(catalogReads()).toHaveLength(1);
    expect(catalogReads()[0][1]).toEqual({ params: { isActive: true, limit: 0 } });
    expect(
      screen.getByText(
        "RouteFlow suggests lines by the names of your products. You choose the ones to add up.",
      ),
    ).toBeVisible();
    const inView = list("Grape 5-CT · Lime 5-CT · Mango 5-CT");
    expect(inView.closest("details")).toBeNull();
    expect(list("Musk · Oud · Rose").closest("details")).toBeNull();
    const add = button("Add 0 product lines");
    expect(inView.compareDocumentPosition(add)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("no line comes ticked; Tick all ticks exactly the lines without a note", async () => {
    mockProducts = [...KITS, ...SCENTS, ...CUPS];
    await find();
    const kit = await screen.findByRole("checkbox", { name: `${KIT} 3 products` });
    const [cup, scent] = [box("Acme Cup 5oz 3 products"), box(/^Acme Scent/)];
    for (const line of [kit, cup, scent]) expect(line).not.toBeChecked();
    expect(button("Add 0 product lines")).toHaveAttribute("aria-disabled", "true");
    const all = button("Tick all");
    expect(all).toHaveAccessibleDescription(
      "Read the names under each line first: each ticked line becomes one total. Lines under Check these first are ticked by hand.",
    );
    expect(all.compareDocumentPosition(scent)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    all.focus();
    await userEvent.keyboard("{Enter}");
    expect(kit).toBeChecked();
    expect(cup).toBeChecked();
    expect(scent).not.toBeChecked();
    expect(button("Add 2 product lines")).toBeVisible();
    expect(button("Untick all")).toHaveFocus();
    await userEvent.click(cup);
    await userEvent.click(scent);
    await userEvent.click(button("Tick all"));
    expect(cup).toBeChecked();
    expect(scent).toBeChecked(); // ticked by hand, kept
    await userEvent.click(button("Untick all"));
    for (const line of [kit, cup, scent]) expect(line).not.toBeChecked();
  });

  it("Tick all is not there when every line has a note, and waits while a save runs", async () => {
    mockProducts = SCENTS;
    await find();
    await screen.findByRole("checkbox", { name: /^Acme Scent/ });
    expect(screen.queryByRole("button", { name: "Tick all" })).toBeNull();
    mockProducts = [...SCENTS, ...KITS];
    await userEvent.click(button("Find product lines"));
    await userEvent.click(await screen.findByRole("checkbox", { name: /^Acme Scent/ }));
    let answer!: () => void;
    mockHold = new Promise((yes) => (answer = yes));
    await userEvent.click(button("Add 1 product line"));
    await waitFor(() => expect(button("Tick all")).toHaveAttribute("aria-disabled", "true"));
    await userEvent.click(button("Tick all"));
    expect(box(`${KIT} 3 products`)).not.toBeChecked();
    await act(async () => answer());
    await screen.findByText("1 product line added");
    await tickAll(); // the rest can still be ticked at once
    expect(button("Add 1 product line")).toBeVisible();
  });

  it("a ticked line that gets another product is a new offer, without the tick", async () => {
    await find();
    await tickAll();
    expect(box(`${KIT} 3 products`)).toBeChecked();
    mockProducts = [...KITS, product("Acme Kit 30K Plum 5-CT")];
    await userEvent.click(button("Find product lines"));
    expect(await screen.findByRole("checkbox", { name: `${KIT} 4 products` })).not.toBeChecked();
  });

  it("every product of a big line is in view, none behind a count", async () => {
    const letter = (i: number) => String.fromCharCode(97 + i);
    const many = Array.from({ length: 59 }, (_, i) =>
      product(`Acme Pod 30K - F${letter(i % 26)}${letter(Math.floor(i / 26))}`),
    );
    mockProducts = [...many, product("Acme Pod 30K - Kiwi Grande", "14.00")];
    await find();
    const line = await screen.findByRole("checkbox", { name: /^Acme Pod 30K / });
    expect(line).not.toBeChecked();
    expect(list(/ · Kiwi Grande$/).textContent!.split(" · ")).toHaveLength(60);
  });

  it.each([
    ["Another price: Kiwi Grande.", product("Acme Gum 500MG - Kiwi Grande", "14.00")],
    ["Another pack size: Kiwi Grande.", product("Acme Gum 500MG - Kiwi Grande", "10.00", 1)],
  ])("no tick, and the product that differs: %s", async (why, odd) => {
    const gums = ["Mint", "Lime"].map((f) => product(`Acme Gum 500MG - ${f}`));
    mockProducts = [...KITS, ...gums, odd];
    await find();
    const check = await screen.findByRole("group", { name: "Check these first" });
    expect(within(check).getByRole("checkbox")).toBe(box(`Acme Gum 500MG 3 products. ${why}`));
    expect(within(check).getByRole("checkbox")).not.toBeChecked();
    expect(list("Kiwi Grande · Lime · Mint")).toBeVisible();
    const sure = box("Acme Kit 30K 5CT 3 products");
    expect(check.compareDocumentPosition(sure)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(sure).not.toBeChecked();
  });

  it("a flavor right after the number: says what to check, not every name", async () => {
    mockProducts = ["Apple", "Berry", "Kiwi"].map((f) => product(`Nimbus 5000 ${f}`));
    await find();
    const why = "Check that the word after the number isn't a size.";
    expect(
      await screen.findByRole("checkbox", { name: `Nimbus 5000 3 products. ${why}` }),
    ).not.toBeChecked();
    expect(list("Apple · Berry · Kiwi")).toBeVisible();
  });

  it("a word of the flavor in the title gives no tick: a person reads the name first", async () => {
    const flavors = ["Mint", "Lime", "Kiwi"];
    mockProducts = ["Zero Nicotine", "Reduced Nicotine", "Jar Excluded"].flatMap((kind) =>
      flavors.map((f) => product(`Nimbus 5000 ${kind} ${f}`)),
    );
    await find();
    const why =
      "Check the line's name: a word like reduced or free may be missing. You can rename a line after you add it.";
    for (const title of ["ZERO NICOTINE", "NICOTINE", "JAR"])
      expect(
        await screen.findByRole("checkbox", { name: `Nimbus 5000 ${title} 3 products. ${why}` }),
      ).not.toBeChecked();
  });

  it("a ticked line shows its name as text; once added, Rename gives it another", async () => {
    const reduced = ["Mint", "Lime", "Kiwi"].map((f) =>
      product(`Nimbus 5000 Reduced Nicotine ${f}`),
    );
    mockProducts = [...KITS, ...reduced];
    await find();
    await tickAll();
    await userEvent.click(box(/^Nimbus 5000 NICOTINE/));
    expect(screen.queryByRole("textbox")).toBeNull(); // no other line has one of these names
    await userEvent.click(button("Add 2 product lines"));
    await openAdded("2 product lines added");
    await rename("Nimbus 5000 NICOTINE", " Nimbus Reduced Nicotine ");
    expect(
      await screen.findByRole("checkbox", { name: /^Nimbus Reduced Nicotine 3 / }),
    ).toBeChecked();
    expect(mockLines.map((l) => l.name).sort()).toEqual([KIT, "Nimbus Reduced Nicotine"].sort());
    expect(screen.queryByText(/^Already saved in another line/)).toBeNull();
  });

  describe("Rename", () => {
    const flavors = ["Kiwi", "Lime", "Mint"].map((f) => `Nimbus Old ${f}`);
    /** An older invoice with 2 pcs of each. */
    const invoice = () =>
      summarizeByProduct(
        flavors.map((name) => ({
          qty: 2,
          unit: "each",
          unitsPerBox: 1,
          product: product(name, "2.00", 1),
        })),
        (l) => l.product,
        mockLines,
      ).map((row) => `${row.name}: ${row.headline}`);
    const OTHERS = [saved("Acme Jar", "Jar a"), saved("Acme Pod", "Pod a")];

    it("takes every product along, archived ones too: older invoices keep their total", async () => {
      mockLines = [OTHERS[0], saved("Nimbus Old", ...flavors), OTHERS[1]];
      const old = mockLines;
      mockProducts = flavors.slice(1).map((n) => product(n)); // the Kiwi is archived
      expect(invoice()).toEqual(["Nimbus Old: 6 pcs"]);
      start();
      await openAdded("3 product lines added");
      await rename("Nimbus Old", "Nimbus New");
      await waitFor(() => expect(box("Nimbus New 3 products")).toHaveFocus());
      expect(mockPatch.mock.calls).toEqual([
        [
          "/settings/invoice",
          { productLinesOn: [saved("Nimbus New", ...flavors)], productLinesOff: flavors },
        ],
      ]);
      expect(mockLines).toEqual([OTHERS[0], saved("Nimbus New", ...flavors), OTHERS[1]]); // same place
      expect(invoice()).toEqual(["Nimbus New: 6 pcs"]);
      const { action, title } = mockToast.mock.lastCall![0];
      expect(title).toBe("Nimbus Old is now Nimbus New");
      act(() => action!.onClick());
      expect(await screen.findByRole("checkbox", { name: "Nimbus Old 3 products" })).toBeVisible();
      expect(mockLines).toEqual(old);
    });

    it("refuses the name of another line in words; its own in other capitals is fine", async () => {
      mockLines = [saved("Nimbus Old", ...flavors), OTHERS[0]];
      start();
      await openAdded("2 product lines added");
      await rename("Nimbus Old", " acme  JAR ");
      const field = screen.getByRole("textbox", { name: "New name for Nimbus Old" });
      expect(field).toHaveAccessibleDescription("Another line has this name.");
      expect(field).toHaveFocus();
      await rename("Nimbus Old", "");
      await rename("Nimbus Old", "  ");
      expect(field).toHaveAccessibleDescription("Type a name, not only spaces.");
      expect(mockPatch).not.toHaveBeenCalled();
      await rename("Nimbus Old", "NIMBUS old");
      expect(await screen.findByRole("checkbox", { name: "NIMBUS old 3 products" })).toBeChecked();
      expect(mockLines).toEqual([saved("NIMBUS old", ...flavors), OTHERS[0]]);
    });

    it("knows a name that another window gave a line since", async () => {
      mockLines = [saved("Nimbus Old", ...flavors)];
      start();
      await openAdded("1 product line added");
      mockLines = [...mockLines, OTHERS[0]];
      await userEvent.click(screen.getByText("Rename"));
      await screen.findByText("2 product lines added");
      await rename("Nimbus Old", "Acme Jar");
      expect(screen.getByText("Another line has this name.")).toBeVisible();
      expect(mockPatch).not.toHaveBeenCalled();
    });

    it("a rename that fails keeps the typed name", async () => {
      mockLines = [saved("Nimbus Old", ...flavors)];
      mockSaveFails = true;
      start();
      await openAdded("1 product line added");
      await rename("Nimbus Old", "Nimbus New");
      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })),
      );
      expect(screen.getByRole("textbox")).toHaveValue("Nimbus New");
      expect(box("Nimbus Old 3 products")).toBeChecked();
    });
  });

  it("new products of two lines a person gave one name: both are offered for it", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    mockLines = [saved("Mine", ...names(KITS.slice(0, 2)), ...names(CUPS.slice(0, 2)))];
    mockProducts = [...KITS, ...CUPS];
    await find();
    expect(await screen.findAllByRole("checkbox", { name: "Mine 1 new product" })).toHaveLength(2);
    expect(error).not.toHaveBeenCalled(); // two rows with one key
    error.mockRestore();
    await tickAll();
    await userEvent.click(button("Add 1 product line"));
    expect(mockLines).toEqual(
      [saved("Mine", ...names([...KITS, ...CUPS]))].map((l) => ({
        ...l,
        products: expect.arrayContaining(l.products),
      })),
    );
  });

  describe("one name for two lines", () => {
    const nimbus = (kind: string, ...flavors: string[]) =>
      flavors.map((f) => product(`Nimbus 5000 - ${f}${kind}`));
    const NORMAL = nimbus("", "Mint", "Lime", "Kiwi");
    const REDUCED = nimbus(" Reduced Nicotine", "Mint", "Lime", "Kiwi");
    const PLUM = nimbus(" Reduced Nicotine", "Plum");
    const SENTENCE = "These lines have the same name and become one total: ";
    /** It stands above the lines and below them: this is the one below. */
    const sentence = () => screen.queryAllByText(new RegExp(`^${SENTENCE}`)).at(-1)?.textContent;
    /** An invoice with `qty` pcs of each. */
    const totals = (qty = 1, products = [...NORMAL, ...REDUCED]) =>
      summarizeByProduct(
        products.map(({ name }) => ({
          qty,
          unit: "each",
          unitsPerBox: 1,
          product: product(name, "2.00", 1),
        })),
        (l) => l.product,
        mockLines,
      ).map((row) => `${row.name}: ${row.headline}`);
    const field = (name: string) => screen.getByRole("textbox", { name: `Name for ${name}` });

    it.each(["", "nimbus 5000", "Nimbus  5000"])(
      "a saved line has it, typed '%s': says it before Add, and saves one line",
      async (typed) => {
        mockLines = [saved("Nimbus 5000", ...names(REDUCED))];
        mockProducts = [...NORMAL, ...REDUCED];
        await find();
        await tickAll();
        if (typed) await userEvent.type(field("Nimbus 5000"), typed);
        expect(sentence()).toMatch(/: nimbus +5000\.$/i);
        await userEvent.click(button("Add 1 product line"));
        await waitFor(() => expect(undo()).toHaveTextContent("Undo adding 1 product line"));
        expect(mockLines).toEqual([saved("Nimbus 5000", ...names(REDUCED), ...names(NORMAL))]);
        expect(sentence()).toBeUndefined();
      },
    );

    it("the upper Add has the sentence beside it, before the press", async () => {
      mockLines = [saved("Nimbus 5000", ...names(REDUCED))];
      mockProducts = [...NORMAL, ...REDUCED];
      await find();
      await tickAll();
      const said = screen.getAllByText(`${SENTENCE}Nimbus 5000.`)[0];
      const [line] = screen.getAllByRole("checkbox", { name: /^Nimbus 5000 3 products/ });
      expect(said.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(said.previousElementSibling).toBe(
        screen.getAllByRole("button", { name: "Add 1 product line" })[0],
      );
      expect(said).not.toHaveAttribute("aria-live"); // the one below is read out: once is enough
    });

    it.each(["rename", "take off"])(
      "%s, then a newer change: its Undo is closed",
      async (first) => {
        mockLines = [
          saved("Nimbus 5000", ...names(NORMAL)),
          saved("Nimbus 5000 NICOTINE", ...names(REDUCED)),
        ];
        start();
        await openAdded("2 product lines added");
        if (first === "rename") await rename("Nimbus 5000", "Nimbus Regular");
        else await userEvent.click(box("Nimbus 5000 3 products"));
        await waitFor(() => expect(openUndos()).toHaveLength(1));
        await rename("Nimbus 5000 NICOTINE", "Nimbus 5000");
        await screen.findByRole("checkbox", { name: "Nimbus 5000 3 products" });
        act(() => openUndos()[0].onClick()); // the oldest one a person can still press
        await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(3));
        expect(totals()).not.toContain("Nimbus 5000: 6 pcs");
        expect(totals()).toContain("Nimbus 5000 NICOTINE: 3 pcs");
      },
    );

    describe("somebody else saved a line of that name meanwhile", () => {
      const MET = "Nimbus 5000 was already there: one total now";
      const theirs = saved("Nimbus 5000", ...names(REDUCED.slice(0, 2)));
      /** 6 pcs of mine and 4 of theirs. */
      const sums = () => totals(2, [...NORMAL, ...REDUCED.slice(0, 2)]);
      const lastToast = () => mockToast.mock.lastCall![0];

      it("Add says so, and its Undo takes off only what this line got", async () => {
        mockProducts = [...NORMAL, ...KITS];
        await find();
        await userEvent.click(await screen.findByRole("checkbox", { name: /^Nimbus 5000/ }));
        await userEvent.click(box(/^Acme Kit/));
        mockLines = [theirs];
        await userEvent.click(button("Add 2 product lines"));
        await waitFor(() => expect(mockToast).toHaveBeenCalled());
        expect(sums()).toEqual(["Nimbus 5000: 10 pcs"]);
        expect(lastToast().title).toBe(MET);
        act(() => lastToast().action!.onClick());
        await waitFor(() => expect(mockLines).toEqual([theirs, saved(KIT, ...names(KITS))]));
      });

      it("Rename says so, and its Undo gives the old line back whole", async () => {
        const mine = saved("Nimbus Old", ...names(NORMAL));
        mockLines = [mine];
        start();
        await openAdded("1 product line added");
        await userEvent.click(screen.getByText("Rename"));
        await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2)); // opening it reads the lines
        mockLines = [mine, theirs];
        await rename("Nimbus Old", "Nimbus 5000");
        await waitFor(() => expect(mockToast).toHaveBeenCalled());
        expect(sums()).toEqual(["Nimbus 5000: 10 pcs"]);
        expect(lastToast().title).toBe(MET);
        act(() => lastToast().action!.onClick());
        await waitFor(() => expect(mockLines).toEqual([theirs, mine]));
      });

      it("an Undo that meets such a line says so too, and can be taken back", async () => {
        mockLines = [saved("Nimbus 5000", ...names(NORMAL))];
        start();
        await openAdded("1 product line added");
        await rename("Nimbus 5000", "Nimbus Regular");
        await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
        mockLines = [...mockLines, theirs];
        act(() => lastToast().action!.onClick());
        await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2));
        expect(lastToast().title).toBe(MET);
        act(() => lastToast().action!.onClick());
        await waitFor(() => expect(sums()).toHaveLength(2));
        expect(sums()).toContain("Nimbus Regular: 6 pcs");
        expect(sums()).toContain("Nimbus 5000: 4 pcs");
      });

      it("a name whose products all stayed in another line joined nothing", async () => {
        mockProducts = NORMAL;
        await find();
        await tickAll();
        mockLines = [theirs, saved("My name", ...names(NORMAL))];
        await userEvent.click(button("Add 1 product line"));
        await waitFor(() => expect(mockToast).toHaveBeenCalled());
        expect(lastToast()).toEqual({ variant: "success", title: "Product lines saved" });
      });
    });

    it("a saved line of that name: one press is one row, and its new product stays its own", async () => {
      mockLines = [saved("Nimbus 5000", ...names(REDUCED))];
      mockProducts = [...NORMAL, ...REDUCED, ...PLUM];
      await find();
      const plum = await screen.findByRole("checkbox", { name: /^Nimbus 5000 1 new product/ });
      // the saved line has this name too, and is ticked
      const normal = screen.getByRole("checkbox", {
        name: /^Nimbus 5000 3 products/,
        checked: false,
      });
      await userEvent.click(normal);
      expect(normal).toBeChecked();
      expect(plum).not.toBeChecked();
      expect(sentence()).toBe(`${SENTENCE}Nimbus 5000.`); // the saved one
      await userEvent.click(plum);
      await userEvent.type(field("Nimbus 5000"), "Nimbus Regular");
      expect(sentence()).toBeUndefined();
      await userEvent.click(button("Add 2 product lines"));
      await waitFor(() => expect(mockLines).toHaveLength(2));
      const inLine = (name: string) => mockLines.find((l) => l.name === name)!.products.sort();
      expect(inLine("Nimbus 5000")).toEqual(names([...REDUCED, ...PLUM]));
      expect(inLine("Nimbus Regular")).toEqual(names(NORMAL));
    });

    it("a saved line with two new products apart: one press ticks one of them", async () => {
      mockLines = [saved("Mine", ...names([...NORMAL, ...REDUCED]))];
      const dear = [...nimbus("", "Fig"), ...PLUM].map((p) => ({ ...p, pricePerUnit: "12.00" }));
      mockProducts = [...NORMAL, ...REDUCED, ...dear];
      await find();
      const [first, second] = await screen.findAllByRole("checkbox", { name: /^Mine 1 new/ });
      await userEvent.click(first);
      expect(first).toBeChecked();
      expect(second).not.toBeChecked();
      expect(sentence()).toBeUndefined();
      expect(button("Add 1 product line")).toBeVisible();
    });

    describe("two windows", () => {
      /** A window of its own, after "Find product lines". */
      const open = async () => {
        const card = within(renderWithProviders(<ProductTotalsCard />).container);
        const press = async (name: string) =>
          userEvent.click((await card.findAllByRole("button", { name }))[0]);
        await press("Find product lines");
        await card.findByRole("checkbox", { name: /^Nimbus 5000 3 products/ });
        const tick = async (name: RegExp) => userEvent.click(card.getByRole("checkbox", { name }));
        const call = async (typed: string) => {
          await userEvent.click(await card.findByText("1 product line added"));
          await userEvent.click(card.getByText("Rename"));
          const field = card.getByRole("textbox", { name: /^New name for/ });
          await userEvent.clear(field);
          await userEvent.type(field, `${typed}{Enter}`);
          await waitFor(() => expect(mockLines[0].name).toBe(typed));
        };
        return { ...card, press, tick, call };
      };

      it("an offer that somebody saved under a name leaves that line alone, and says so", async () => {
        mockProducts = NORMAL;
        const [a, b] = [await open(), await open()];
        await a.tick(/^Nimbus 5000/);
        await a.press("Add 1 product line");
        await a.call("My name");
        const mine = [saved("My name", ...names(NORMAL))];
        expect(mockLines).toEqual(mine);

        await b.press("Tick all");
        await b.press("Add 1 product line");
        const why =
          "Already saved in another line, so they stay there: products of Nimbus 5000, in My name.";
        expect(await b.findByText(why)).toBeVisible();
        expect(mockLines).toEqual(mine);
        expect(b.queryByRole("button", { name: /^Undo/ })).toBeNull(); // nothing of it is B's
      });

      it("Undo leaves a line that somebody else had added before this press, and says so", async () => {
        mockProducts = [...NORMAL, ...KITS];
        const [a, b] = [await open(), await open()];
        await a.tick(/^Nimbus 5000/);
        await a.press("Add 1 product line");
        const theirs = [saved("Nimbus 5000", ...names(NORMAL))];
        await waitFor(() => expect(mockLines).toEqual(theirs));

        await b.tick(/^Nimbus 5000/);
        await b.tick(/^Acme Kit/);
        await b.press("Add 2 product lines");
        await b.findByText("2 product lines added");
        await userEvent.click(b.getByRole("button", { name: /^Undo adding/ }));
        await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(3));
        expect(mockLines).toEqual(theirs);
        const why = "Already saved before you pressed Add, so Undo leaves them: Nimbus 5000.";
        expect(await b.findAllByText(why)).toHaveLength(2);
        expect(b.queryByRole("button", { name: /^Undo/ })).toBeNull();
      });

      it("Find reads the saved lines again: one name for two lines is said before Add", async () => {
        mockProducts = [...NORMAL, ...REDUCED];
        const [a, b] = [await open(), await open()];
        await a.tick(/^Nimbus 5000 NICOTINE/);
        await a.press("Add 1 product line");
        await a.call("Nimbus 5000");

        await b.press("Find product lines");
        await b.findByText("1 product line added");
        expect(b.queryByRole("checkbox", { name: /NICOTINE/ })).toBeNull();
        await b.press("Tick all");
        expect(b.getAllByText(`${SENTENCE}Nimbus 5000.`)).toHaveLength(2);
      });
    });

    it("a tick ends when a new Find adds a note to its line", async () => {
      mockProducts = NORMAL;
      await find();
      await tickAll();
      expect(button("Add 1 product line")).toBeVisible();
      mockProducts = [...NORMAL.slice(1), { ...NORMAL[0], pricePerUnit: "12.00" }];
      await userEvent.click(button("Find product lines"));
      const noted = await screen.findByRole("checkbox", { name: /Another price: Mint/ });
      expect(noted).not.toBeChecked();
    });

    it("no typed name is lost with a save: not of a line left out, and none is typed meanwhile", async () => {
      // both suggested names are taken, so both have a field
      mockLines = [
        saved("Nimbus 5000", ...names([...REDUCED, ...PLUM])),
        saved(KIT, ...names(CUPS)),
      ];
      mockProducts = [...NORMAL, ...REDUCED, ...PLUM, ...KITS, ...CUPS];
      await find();
      await tickAll();
      await userEvent.type(field(KIT), "My kits");
      await userEvent.type(field("Nimbus 5000"), "Later");
      await userEvent.click(box(/^Nimbus 5000 3 products/));
      let answer!: () => void;
      mockHold = new Promise((yes) => (answer = yes));
      await userEvent.click(button("Add 1 product line"));
      await waitFor(() => expect(field(KIT)).toHaveAttribute("readonly"));
      await act(async () => answer());
      await screen.findByText("3 product lines added");
      await userEvent.click(box(/^Nimbus 5000 3 products/));
      expect(field("Nimbus 5000")).toHaveValue("Later");
      expect(field("Nimbus 5000")).not.toHaveAttribute("readonly");
    });

    it("clearing a saved line offers its products without the tick a new one of them had", async () => {
      mockLines = [saved("Nimbus Light", ...names(REDUCED))];
      mockProducts = [...REDUCED, ...nimbus(" Reduced Nicotine", "Apple")];
      await find();
      await userEvent.click(await screen.findByRole("checkbox", { name: /1 new product/ }));
      await openAdded("1 product line added");
      await userEvent.click(box("Nimbus Light 3 products"));
      const again = await screen.findByRole("checkbox", { name: /^Nimbus 5000 NICOTINE 4 / });
      expect(again).not.toBeChecked();
    });
  });

  it("no tick without a size, or with only two products", async () => {
    const creams = ["Acme Cream - Aloe", "Acme Cream - Mint"].map((n) => product(n));
    mockProducts = [...SCENTS, ...KITS.slice(0, 2), ...creams];
    await find();
    expect(
      await screen.findByRole("checkbox", { name: "Acme Scent 3 products. No size in the name." }),
    ).not.toBeChecked();
    expect(box(`${KIT} 2 products. Only two products.`)).not.toBeChecked();
    const both = "No size in the name. Only two products.";
    expect(box(`Acme Cream 2 products. ${both}`)).not.toBeChecked();
  });

  it("adds each line with the whole names of its products, and keeps the keyboard on the card", async () => {
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Scent/ }));
    await tickAll();
    await userEvent.click(button("Add 2 product lines"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      productLinesOn: [saved(KIT, ...names(KITS)), saved("Acme Scent", ...names(SCENTS))],
    });
    await screen.findByText("No new product lines found.");
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Product lines" })).toHaveFocus(),
    );
    await openAdded("2 product lines added");
    expect(box(`${KIT} 3 products`)).toBeChecked();
    expect(list(names(KITS).join(" · "))).toBeVisible();
    expect(mockToast).toHaveBeenCalledWith({ variant: "success", title: "Product lines saved" });
  });

  it("a save that fails says so and keeps the ticks", async () => {
    mockSaveFails = true;
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Scent/ }));
    await userEvent.click(button("Add 1 product line"));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't save Product lines", variant: "error" }),
      ),
    );
    expect(box(/Acme Scent/)).toBeChecked();
    expect(box(/Acme Kit 30K/)).not.toBeChecked();
    expect(button("Add 1 product line")).toBeEnabled();
    expect(screen.queryByText(/added$/)).toBeNull();
    expect(undo()).toBeNull();
  });

  it("Add stands beside Tick all too: the same button, by keyboard", async () => {
    await find();
    const adds = (name: string) => screen.getAllByRole("button", { name });
    await screen.findByRole("button", { name: "Tick all" });
    const [top, end] = adds("Add 0 product lines");
    expect(button("Tick all").nextElementSibling).toBe(top);
    expect(box(/Acme Kit 30K/).compareDocumentPosition(end)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    for (const add of [top, end]) expect(add).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(top);
    expect(mockPatch).not.toHaveBeenCalled();
    await tickAll();
    expect(adds("Add 1 product line")).toEqual([top, end]);
    await userEvent.keyboard("{Tab}{Enter}");
    expect(await screen.findByText("1 product line added")).toBeVisible();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockLines).toEqual([saved(KIT, ...names(KITS))]);
    expect(top).toHaveFocus(); // lines are left, so the button stays
  });

  it.each([
    ["an answer that doesn't tell", { response: { status: 500 } }, "Product lines"],
    ["no answer", { request: {} }, "Product lines"],
    ["a refusal", { response: { status: 400 } }, "Product lines"],
    ["a place on the card, no answer", { request: {} }, "Total by product"],
  ])("a failed save never tells to refresh the ticks away: %s", async (_case, err, what) => {
    mockError = err;
    const isKnown = "response" in err && err.response?.status === 400;
    const { queryClient } = await find();
    await tickAll();
    await userEvent.click(what === "Product lines" ? button("Add 1 product line") : box("Orders"));
    const lines =
      "This may not have been saved. Your ticks and names are still here. Search again to see what was saved, then try again.";
    const said = what === "Product lines" ? lines : expect.stringContaining("Refresh");
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        variant: "error",
        title: `Couldn't save ${what}`,
        description: isKnown ? undefined : said,
      }),
    );
    // the app-wide toast words only what this card doesn't
    const { meta } = queryClient.getMutationCache().getAll().at(-1)!;
    expect((meta?.localErrorToast as (e: unknown) => boolean)(err)).toBe(!isKnown);
    expect(box(/Acme Kit 30K/)).toBeChecked();
  });

  it("nothing ticked saves nothing", async () => {
    await find();
    await screen.findByRole("checkbox", { name: /Acme Kit 30K/ });
    await userEvent.click(button("Add 0 product lines"));
    expect(button("Add 0 product lines")).toHaveAttribute("aria-disabled", "true");
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("once a line is saved, a new product of it comes without a tick, like any other line", async () => {
    mockLines = [saved("My kits", ...names(KITS.slice(0, 2)))];
    mockProducts = [...KITS, ...CUPS];
    await find();
    const fresh = await screen.findByRole("checkbox", { name: "My kits 1 new product" });
    expect(fresh).not.toBeChecked();
    expect(list("Grape 5-CT")).toBeVisible();
    expect(box("Acme Cup 5oz 3 products")).not.toBeChecked();
    await userEvent.click(fresh);
    await userEvent.click(button("Add 1 product line"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      productLinesOn: [saved("My kits", "Acme Kit 30K Grape 5-CT")],
    });
    await waitFor(() => expect(undo()).toBeVisible());
    expect(box("Acme Cup 5oz 3 products")).not.toBeChecked();
  });

  it("clearing an added line takes off its products, focus kept while it saves", async () => {
    mockLines = [saved("Acme Jar", "Jar a", "Jar b"), saved("Acme Pod", "Pod a")];
    let answer!: () => void;
    mockHold = new Promise((yes) => (answer = yes));
    start();
    await openAdded("2 product lines added");
    const jar = box("Acme Jar 2 products");
    expect(jar).toBeChecked();
    expect(
      screen.getByText(/^Products grouped as variants count with their group instead\./),
    ).toBeVisible();
    await userEvent.click(jar);
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      productLinesOff: ["Jar a", "Jar b"],
    });
    await waitFor(() => expect(jar).toHaveAttribute("aria-disabled", "true"));
    expect(jar).not.toBeChecked();
    expect(jar).toHaveFocus();
    await userEvent.click(box("Acme Pod 1 product"));
    expect(mockPatch).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    await screen.findByText("1 product line added");
    expect(jar).not.toBeInTheDocument();
    expect(box("Acme Pod 1 product")).toBeChecked();
    expect(catalogReads()).toHaveLength(0);
  });

  it("after a removal the next box has the focus and the view stays", async () => {
    mockLines = ["Bar", "Cup", "Pod"].map((n) => saved(`Acme ${n}`, `${n} a`));
    const focus = jest.spyOn(HTMLElement.prototype, "focus");
    start();
    await openAdded("3 product lines added");
    await userEvent.click(box(/Acme Cup/));
    await waitFor(() => expect(box(/Acme Pod/)).toHaveFocus());
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    await userEvent.click(box(/Acme Pod/));
    await waitFor(() => expect(box(/Acme Bar/)).toHaveFocus());
    await userEvent.click(box(/Acme Bar/));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Product lines" })).toHaveFocus(),
    );
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  it("a line that was taken off comes back without its tick", async () => {
    await find();
    await tickAll();
    await userEvent.click(button("Add 1 product line"));
    await openAdded("1 product line added");
    await userEvent.click(box(/Acme Kit 30K/));
    await waitFor(() => expect(screen.queryByText("1 product line added")).toBeNull());
    expect(box(`${KIT} 3 products`)).not.toBeChecked();
    expect(button("Add 0 product lines")).toBeInTheDocument();
  });

  it("Undo sends exactly the names of the last press, and stands right after the Add button", async () => {
    mockLines = [saved("Acme Pod", "Pod a")];
    mockProducts = [...KITS, ...SCENTS, ...CUPS];
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Kit 30K/ }));
    await userEvent.click(box(/Acme Cup/));
    await userEvent.click(button("Add 2 product lines"));
    await waitFor(() => expect(undo()).toBeVisible());
    const added = mockPatch.mock.lastCall![1].productLinesOn as ProductLine[];
    expect(undo()).toHaveTextContent("Undo adding 2 product lines");
    const add = button("Add 0 product lines"); // the scents are still offered
    expect(add).toHaveFocus();
    expect(add.nextElementSibling).toBe(undo());
    await userEvent.click(undo()!);
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/invoice", {
      productLinesOff: added.flatMap((l) => l.products),
    });
    await waitFor(() => expect(undo()).toBeNull());
    await openAdded("1 product line added");
    expect(box("Acme Pod 1 product")).toBeChecked();
  });

  it("what stands below the lines after Add stands beside the upper Add too", async () => {
    mockProducts = [...KITS, ...CUPS];
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Kit 30K/ }));
    await userEvent.click(button("Add 1 product line"));
    await waitFor(() => expect(undo()).toBeVisible());
    const adds = screen.getAllByRole("button", { name: "Add 0 product lines" });
    const undos = screen.getAllByRole("button", { name: "Undo adding 1 product line" });
    expect(adds.map((add) => add.nextElementSibling)).toEqual(undos);
    expect(undos).toHaveLength(2);
    await userEvent.click(undos[0]);
    await waitFor(() => expect(mockLines).toEqual([]));
  });

  it.each([
    ["only lines with a note are left", [...KITS, ...SCENTS], 2],
    ["no line is left", KITS, 1],
  ])("after Tick all and Add, when %s, Undo is in view", async (_case, catalog, times) => {
    mockProducts = catalog;
    await find();
    await tickAll();
    await userEvent.click(screen.getAllByRole("button", { name: "Add 1 product line" })[0]);
    await screen.findByText("1 product line added");
    const undos = screen.getAllByRole("button", { name: "Undo adding 1 product line" });
    expect(undos).toHaveLength(times);
    expect(screen.queryByRole("button", { name: "Tick all" })).toBeNull();
    if (times === 2)
      expect(undos[0].compareDocumentPosition(box(/^Acme Scent/))).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
  });

  it("an Undo of before the page was left is closed by the next change", async () => {
    mockLines = [saved("Acme Jar", "Jar a"), saved("Acme Pod", "Pod a")];
    const card = start();
    await openAdded("2 product lines added");
    await rename("Acme Jar", "Acme Pot");
    await waitFor(() => expect(openUndos()).toHaveLength(1));
    card.unmount();
    start();
    await openAdded("2 product lines added");
    await rename("Acme Pod", "Acme Jar");
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2));
    expect(openUndos()).toHaveLength(1);
  });

  it("a line cleared by hand after the press no longer counts for Undo", async () => {
    mockProducts = [...KITS, ...CUPS];
    await find();
    await tickAll();
    await userEvent.click(button("Add 2 product lines"));
    await openAdded("2 product lines added");
    await userEvent.click(box(/Acme Cup/));
    await waitFor(() => expect(undo()).toHaveTextContent("Undo adding 1 product line"));
    await userEvent.click(undo()!);
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/invoice", {
      productLinesOff: names(KITS),
    });
  });

  it("a tick by hand ends with its add: a later product that differs comes without one", async () => {
    const kiwi = product("Acme Kit 30K Kiwi 5-CT", "14.00");
    const plum = product("Acme Kit 30K Plum 5-CT", "14.00");
    mockLines = [saved(KIT, ...names(KITS))];
    mockProducts = [...KITS, kiwi];
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Another price: Kiwi/ }));
    await userEvent.click(button("Add 1 product line"));
    await screen.findByText("No new product lines found.");
    mockProducts = [...KITS, kiwi, plum];
    await userEvent.click(button("Find product lines"));
    expect(
      await screen.findByRole("checkbox", { name: /Another price: Plum 5-CT/ }),
    ).not.toBeChecked();
  });

  it("a tick by hand ends when its line is cleared: the line is offered without one", async () => {
    mockLines = [saved(KIT, ...names(KITS))];
    mockProducts = [...KITS, product("Acme Kit 30K Kiwi 5-CT", "14.00")];
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Another price: Kiwi/ }));
    await openAdded("1 product line added");
    await userEvent.click(box(`${KIT} 3 products`));
    await waitFor(() => expect(screen.queryByText("1 product line added")).toBeNull());
    expect(box(/4 products. Another price: Kiwi/)).not.toBeChecked();
  });

  it("a second add that fails keeps the Undo of the first", async () => {
    mockProducts = [...KITS, ...SCENTS];
    await find();
    await tickAll();
    await userEvent.click(button("Add 1 product line"));
    await waitFor(() => expect(undo()).toBeVisible());
    mockSaveFails = true;
    await userEvent.click(box(/Acme Scent/));
    await userEvent.click(button("Add 1 product line"));
    await waitFor(() =>
      expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ variant: "error" })),
    );
    mockSaveFails = false;
    await userEvent.click(undo()!);
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/invoice", {
      productLinesOff: names(KITS),
    });
  });

  it("a cleared line can be put back whole from the toast, archived products too", async () => {
    const jar = saved("Acme Jar", "Jar a", "Jar b");
    mockLines = [jar, saved("Acme Pod", "Pod a")];
    start();
    await openAdded("2 product lines added");
    await userEvent.click(box(/Acme Jar/));
    await screen.findByText("1 product line added");
    const { action, ...said } = mockToast.mock.lastCall![0];
    expect(said).toEqual({ variant: "success", title: "Acme Jar taken off", duration: 10_000 });
    expect(action!.label).toBe("Undo");
    act(() => action!.onClick());
    expect(await screen.findByText("2 product lines added")).toBeVisible();
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/invoice", { productLinesOn: [jar] });
  });

  it("says when there is nothing new, and when the products can't be read", async () => {
    mockProducts = [product("Acme Tray")];
    await find();
    expect(await screen.findByText("No new product lines found.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Add/ })).toBeNull();
    mockReadFails = true;
    await userEvent.click(button("Find product lines"));
    expect(await screen.findByText("Couldn't read your products.")).toBeVisible();
    mockReadFails = false;
    mockProducts = KITS;
    await userEvent.click(button("Find product lines"));
    expect(await screen.findByRole("checkbox", { name: /Acme Kit 30K/ })).toBeVisible();
  });
});

describe("ProductLinesPicker makes families (W-3743)", () => {
  type Row = ReturnType<typeof product> & { nameIsWhole?: boolean };
  type Body = {
    linkId: string;
    familyName?: string;
    parentProductId?: string;
    assignments: Array<{ id: string; variantName: string; seenParentId: null }>;
  };
  const LINK = "/products/bulk-assign-parent";
  const UNDO = "/products/family-links/undo";
  const CUP = "Acme Cup 5oz";
  const lost = Object.assign(new Error("Network Error"), { isAxiosError: true });
  const answer = (status: number, data: unknown = {}) =>
    Object.assign(new Error("no"), { isAxiosError: true, response: { status, data } });
  const heading = (name = "") => `family of ${name}`;
  /** As the server: a product joins, and stands under its heading from then on. */
  const join = (body: Body, refused: Record<string, string> = {}) => {
    const id = body.parentProductId ?? heading(body.familyName);
    const parent = { name: id.replace("family of ", "") };
    const ids = body.assignments.map((a) => a.id);
    const ok = ids.filter((i) => !refused[i]);
    mockProducts = (mockProducts as Row[]).map((p) =>
      ok.includes(p.id) ? { ...p, parentProductId: id, parent, nameIsWhole: true } : p,
    ) as unknown[];
    mockLast = {
      linkId: body.linkId,
      at: "2026-12-31T18:00:00Z",
      families: 1,
      products: ok.length,
    };
    return {
      succeeded: ok,
      failed: ids.filter((i) => refused[i]).map((i) => ({ id: i, reason: refused[i] })),
      linkId: body.linkId,
      family: { id, name: parent.name },
    };
  };
  const sent = () =>
    mockPost.mock.calls.filter(([url]) => url === LINK).map(([, body]) => body as Body);
  const press = async (name: string) =>
    userEvent.click((await screen.findAllByRole("button", { name })).at(-1)!);

  beforeEach(() => {
    mockDenied = [];
    mockProducts = [...KITS, ...CUPS];
    mockPost.mockReset().mockImplementation((_url, body) => join(body));
  });

  it("one request for each ticked line, with product ids and one link id; no names are saved", async () => {
    await find();
    await tickAll();
    await press("Make 2 families");
    expect(await screen.findByText("2 families are ready.")).toBeVisible();
    expect(sent().map((b) => [b.familyName, b.assignments.map((a) => a.id)])).toEqual([
      [KIT, ["Grape", "Lime", "Mango"].map((f) => `Acme Kit 30K ${f} 5-CT`)],
      [CUP, ["Blue", "Gray", "Red"].map((f) => `${CUP} ${f}`)],
    ]);
    expect(sent()[1].assignments[0]).toEqual({
      id: `${CUP} Blue`,
      variantName: "Blue",
      seenParentId: null,
    });
    expect(sent()[0].linkId).toBeTruthy();
    expect(sent()[1].linkId).toBe(sent()[0].linkId);
    expect(mockPatch).not.toHaveBeenCalled();
    expect(await screen.findByText("No new product families found.")).toBeVisible();
    expect(screen.getByText("2 families are ready.").parentElement).toHaveFocus();
  });

  it.each([
    ["without the Catalog right", () => (mockDenied = ["CATALOG"])],
    ["while the rights are read", () => (mockPending = true)],
    ["when they can't be read", () => (mockReadFailed = true)],
  ])("%s the card saves names, as before", async (_when, set) => {
    set();
    await find();
    await tickAll();
    await userEvent.click(button("Add 2 product lines"));
    await screen.findByText("2 product lines added");
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet.mock.calls.some(([url]) => /family-links/.test(url))).toBe(false);
  });

  it("the connection drops at the second one: the first is made, the second stays ticked", async () => {
    mockPost.mockImplementationOnce((_url, body) => join(body)).mockRejectedValueOnce(lost);
    await find();
    await tickAll();
    await press("Make 2 families");
    expect(await screen.findByText("1 family is ready.")).toBeVisible();
    expect(mockToast.mock.lastCall![0]).toMatchObject({
      variant: "error",
      title: "Couldn't make every family",
    });
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: /Acme Kit/ })).toBeNull());
    expect(box(`${CUP} 3 products`)).toBeChecked();
    await press("Make 1 family");
    expect(await screen.findByText("1 family is ready.")).toBeVisible();
    expect(sent().map((b) => b.familyName)).toEqual([KIT, CUP, CUP]);
  });

  it("the first request fails: no result line, the ticks stay; the headings say families", async () => {
    mockPost.mockRejectedValue(lost);
    await find();
    expect(screen.getByRole("heading", { name: "Product families" })).toBeVisible();
    await tickAll();
    await press("Make 2 families");
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(await screen.findAllByRole("button", { name: "Make 2 families" })).toHaveLength(2);
    expect(screen.queryByText(/ready\.$/)).toBeNull();
  });

  it("the last press can't be read after a make: it says so, hides the older Undo, and tries again", async () => {
    mockLast = { linkId: "old", at: "2026-12-30T18:00:00Z", families: 1, products: 9 };
    await find();
    await screen.findAllByRole("button", { name: "Undo grouping 9 products" });
    await tickAll();
    mockLastFails = true;
    await press("Make 2 families");
    expect(await screen.findByText(/^Couldn't read what was grouped last/)).toBeVisible();
    expect(undo()).toBeNull();
    mockLastFails = false;
    await press("Try again");
    expect(await screen.findAllByRole("button", { name: "Undo grouping 3 products" })).toBeTruthy();
    expect(screen.queryByText(/^Couldn't read what was grouped last/)).toBeNull();
  });

  it("a family the server refuses is listed, and the next ones are made", async () => {
    mockPost.mockRejectedValueOnce(answer(409, { code: "NAME_TAKEN" }));
    await find();
    expect(await screen.findAllByRole("button", { name: "Make families" })).toHaveLength(2);
    await tickAll();
    await press("Make 2 families");
    expect(await screen.findByText("1 family is ready.")).toBeVisible();
    expect(screen.getByRole("listitem")).toHaveTextContent(
      `${KIT}: There is already a product called "${KIT}". Give the family another name.`,
    );
    expect(box(`${KIT} 3 products`)).toBeChecked();
  });

  it("the server's rate limit isn't the person's: it waits and goes on", async () => {
    rateLimit.waitMs = 0;
    mockPost.mockRejectedValueOnce(answer(429));
    await find();
    await tickAll();
    await press("Make 2 families");
    await waitFor(() => expect(sent()).toHaveLength(3));
    expect(await screen.findByText("2 families are ready.")).toBeVisible();
    expect(sent()[1]).toEqual(sent()[0]);
  });

  it("a product that is left out stays on its own; the name can be changed", async () => {
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: `${KIT} 3 products` }));
    await userEvent.click(screen.getByText(/^Change the name/));
    await userEvent.click(box("Acme Kit 30K Lime 5-CT"));
    expect(box(`${KIT} 2 of 3 products`)).toBeChecked();
    const name = screen.getByRole("textbox", { name: `Family name for ${KIT}` });
    await userEvent.clear(name);
    await userEvent.type(name, "Acme Kit Mine");
    await press("Make 1 family");
    await screen.findByText("1 family is ready.");
    expect(sent()[0].familyName).toBe("Acme Kit Mine");
    expect(sent()[0].assignments.map((a) => a.id)).toEqual([
      "Acme Kit 30K Grape 5-CT",
      "Acme Kit 30K Mango 5-CT",
    ]);
  });

  it("new flavors go to the family that is there, by its id", async () => {
    const id = "f1";
    mockProducts = [
      ...KITS.map((p) => ({ ...p, parentProductId: id, parent: { name: KIT }, nameIsWhole: true })),
      product("Acme Kit 30K Plum 5-CT"),
      product("Acme Kit 30K Kiwi 5-CT"),
    ];
    await find();
    await userEvent.click(
      await screen.findByRole("checkbox", { name: `2 new flavors for ${KIT}` }),
    );
    await press("Add to 1 family");
    await screen.findByText("1 family is ready.");
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ parentProductId: id });
    expect(sent()[0]).not.toHaveProperty("familyName");
  });

  it("201 products go in two requests, the second one to the family of the first", async () => {
    const letter = (i: number) => String.fromCharCode(97 + i);
    mockProducts = Array.from({ length: 201 }, (_, i) =>
      product(`Acme Pod 30K - F${letter(i % 26)}${letter(Math.floor(i / 26))}`),
    );
    await find();
    await tickAll();
    await press("Make 1 family");
    await screen.findByText("1 family is ready.");
    expect(sent().map((b) => b.assignments.length)).toEqual([200, 1]);
    expect(sent()[1]).toMatchObject({ parentProductId: heading("Acme Pod 30K") });
  });

  it("what can't join is listed by name with the reason; a parent alone is no family made", async () => {
    const why = 'It is already in the family "Acme Other".';
    mockProducts = KITS;
    mockPost.mockImplementationOnce((_url, body) => {
      const { family, ...rest } = join(body, { "Acme Kit 30K Lime 5-CT": why });
      return {
        ...rest,
        succeeded: ["Acme Kit 30K Grape 5-CT"],
        family: { ...family, id: "Acme Kit 30K Grape 5-CT" },
      };
    });
    await find();
    await tickAll();
    await press("Make 1 family");
    expect(await screen.findByText("These stayed as they were:")).toBeVisible();
    expect(screen.queryByText(/ready\.$/)).toBeNull();
    expect(screen.getByRole("listitem")).toHaveTextContent(`Acme Kit 30K Lime 5-CT: ${why}`);
  });

  describe("lines saved as names stay whole", () => {
    const mine = saved("My kits", ...names(KITS));
    const free = () => {
      mockProducts = KITS;
      mockLast = null;
      return { done: names(KITS), kept: [], next: null };
    };
    const make = async () => {
      // the offer stands above the saved line
      const offers = await screen.findAllByRole("checkbox", { name: "My kits 3 products" });
      expect(offers).toHaveLength(2);
      await userEvent.click(offers[0]);
      await press("Make 1 family");
    };
    const takeBack = async () => {
      mockPost.mockImplementation(free);
      await press("Undo grouping 3 products");
      await screen.findByText("3 products are on their own again.");
    };
    beforeEach(() => {
      mockLines = [mine];
      mockProducts = KITS;
    });
    /** No settings are written at any time: that also needs the right to change them. */
    afterEach(() => {
      expect(mockLines).toEqual([mine]);
      expect(mockPatch).not.toHaveBeenCalled();
    });

    it("offered under the saved name; made, not offered again, and the card says what counts", async () => {
      await find();
      await make();
      await screen.findByText("1 family is ready.");
      expect(sent()[0].familyName).toBe("My kits");
      expect(await screen.findByText("No new product families found.")).toBeVisible();
      await openAdded("1 product line added");
      expect(
        screen.getByText("Products in a family count with their family instead."),
      ).toBeVisible();
    });

    it("Undo in another browser", async () => {
      const { unmount } = await find();
      await make();
      await screen.findByText("1 family is ready.");
      unmount();
      localStorage.clear();
      start();
      await takeBack();
    });

    it("the browser can't store anything", async () => {
      const store = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("full");
      });
      await find();
      await make();
      await screen.findByText("1 family is ready.");
      await takeBack();
      store.mockRestore();
    });

    it("the Undo's answer is lost, and nothing can be read: the button stays", async () => {
      await find();
      await make();
      await screen.findByText("1 family is ready.");
      mockPost.mockRejectedValueOnce(lost);
      mockLastFails = true;
      await press("Undo grouping 3 products");
      await waitFor(() =>
        expect(mockToast.mock.lastCall![0]).toMatchObject({ title: "Couldn't undo everything" }),
      );
      expect(screen.queryByText(/own again/)).toBeNull();
      mockLastFails = false;
      await takeBack();
    });

    it("the family's answer is lost, pressed again, then Undo", async () => {
      mockPost.mockImplementationOnce((_url, body) => {
        const before = mockProducts;
        join(body);
        mockProducts = before; // the page still offers them
        throw lost;
      });
      await find();
      await make();
      await waitFor(() => expect(mockToast).toHaveBeenCalled());
      await press("Make 1 family");
      await screen.findByText("1 family is ready.");
      expect(sent()).toHaveLength(2);
      await takeBack();
    });
  });

  it("after a reload Undo is there without a search; it goes on to the end and lists what stayed", async () => {
    mockLast = { linkId: "L1", at: "2026-12-31T18:00:00Z", families: 2, products: 3 };
    mockPost
      .mockResolvedValueOnce({ done: ["a", "b"], kept: [], next: "b" })
      .mockImplementationOnce(() => {
        mockLast = null;
        return {
          done: [],
          kept: [{ id: "c", name: "Acme C", reason: "It was changed." }],
          next: null,
        };
      });
    start();
    await press("Undo grouping 3 products");
    expect(await screen.findByText("2 products are on their own again.")).toBeVisible();
    expect(mockPost.mock.calls).toEqual([
      [UNDO, { linkId: "L1" }],
      [UNDO, { linkId: "L1", after: "b" }],
    ]);
    expect(screen.getByRole("listitem")).toHaveTextContent("Acme C: It was changed.");
    await waitFor(() => expect(undo()).toBeNull());
    expect(catalogReads()).toHaveLength(0);
  });

  it("shows how far it is, sends nothing twice, and stops when the page is left", async () => {
    let go!: () => void;
    mockPost.mockImplementationOnce(async (_url, body) => {
      await new Promise<void>((yes) => (go = yes));
      return join(body);
    });
    const { unmount } = await find();
    await tickAll();
    await press("Make 2 families");
    expect(await screen.findAllByRole("button", { name: "Making families: 0 of 2" })).toHaveLength(
      2,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/^Keep this page open/);
    await press("Making families: 0 of 2");
    unmount();
    await act(async () => go());
    expect(sent()).toHaveLength(1);
  });
});
