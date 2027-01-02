/** W-4027: the one-line add under a family's variants, through the editor that holds it. */
import * as React from "react";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Providers } from "@/app/providers";
import { UNCONFIRMED_COPY } from "@/lib/credit-note-error-copy";
import { FamilyVariantsEditor } from "./FamilyVariantsEditor";

const patch = jest.fn();
const get = jest.fn();
let role = "OPERATOR";
let modes: Record<string, string> | undefined;
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role } }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { patch: (...a: unknown[]) => patch(...a), get: (...a: unknown[]) => get(...a) },
}));

const variantOf = (id: string, variantName: string, extra = {}) => ({
  id,
  name: `Widget ${variantName}`,
  variantName,
  sku: null,
  pricePerUnit: "1.50",
  isActive: true,
  ...extra,
});
const CHERRY = variantOf("v1", "Cherry");
const listRead = jest.fn(async () => []);
/** Stands for the page's product read. */
function Page() {
  useQuery({ queryKey: ["products", "fam1"], queryFn: listRead });
  return null;
}
const ui = (
  variants: object[] = [CHERRY],
  price: string | number = "3.00",
  id = "fam1",
  unitsPerBox?: number | null,
) => (
  <Providers>
    <Page />
    <FamilyVariantsEditor
      familyId={id}
      variants={variants as never}
      familyName="Widget"
      main={{ pricePerUnit: price, unitsPerBox }}
    />
  </Providers>
);
/** The page with its features read (or refused). */
const mount = async (...args: Parameters<typeof ui>) => {
  const page = render(ui(...args));
  await act(async () => undefined);
  return page;
};
const line = () => within(screen.getByRole("form", { name: "Add a variant" }));
const box = (label: string) => line().getByLabelText(`New variant ${label}`) as HTMLInputElement;
const values = () => [box("Name"), box("SKU"), box("Barcode"), box("Price")].map((b) => b.value);
const sent = () => patch.mock.calls.map(([, body]) => body.add[0]);
const refuse = (field: string, value: string, reason: string) => ({
  response: {
    status: 409,
    data: { code: "FAMILY_ROWS_CONFLICT", rows: [{ row: 0, field, value, reason }] },
  },
});
/** A slow server: each call waits until the test answers it. */
const slow = () => {
  const calls: Array<{ ok: () => Promise<void>; fail: (err: object) => Promise<void> }> = [];
  patch.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        calls.push({
          ok: () => act(async () => resolve({ data: { added: ["x"] } })),
          fail: (err) => act(async () => reject(err)),
        });
      }),
  );
  return calls;
};

afterEach(() => onlineManager.setOnline(true));
beforeEach(() => {
  jest.clearAllMocks();
  patch.mockReset();
  patch.mockResolvedValue({ data: { added: ["x"] } });
  role = "OPERATOR";
  modes = { mixed_packs: "off" };
  get.mockImplementation(async () => ({ data: { modes } }));
});

describe("one short line adds a variant", () => {
  it("is open without a press; typing, Tab and Enter save it, and the line is ready again", async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(box("Name"));
    await user.keyboard("Mint{Tab}1042{Tab}0400{Tab}{Enter}");
    expect(patch.mock.calls).toEqual([
      [
        "/products/fam1/variants",
        { add: [{ name: "Mint", sku: "1042", barcode: "0400", pricePerUnit: "3.00" }] },
      ],
    ]);
    expect([box("Name"), box("SKU"), box("Barcode"), box("Price")].map((b) => b.value)).toEqual([
      "",
      "",
      "",
      "3.00",
    ]);
    expect(box("Name")).toHaveFocus();
  });

  it("ten in a row from the keyboard", async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(box("Name"));
    const names = Array.from({ length: 10 }, (_, i) => `Mint ${i + 1}`);
    await user.keyboard(names.map((n) => `${n}{Enter}`).join(""));
    await waitFor(() => expect(sent().map((v) => v.name)).toEqual(names));
  });

  it("the Add button does the same, and a typed price goes along", async () => {
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), " Mint ");
    await user.clear(box("Price"));
    await user.type(box("Price"), "5.25");
    await user.click(line().getByRole("button", { name: "Add" }));
    expect(sent()).toEqual([{ name: "Mint", pricePerUnit: "5.25" }]);
  });

  it.each([["0"], [0]])("main price %p: the box is blank and says so", async (price) => {
    const user = userEvent.setup();
    render(ui([CHERRY], price));
    await act(async () => undefined);
    expect(box("Price")).toHaveValue("");
    await user.type(box("Name"), "Mint{Enter}");
    expect(line().getByText("Enter a price.")).toBeInTheDocument();
    expect(box("Price")).toHaveFocus();
    expect(box("Name")).toHaveValue("Mint");
    expect(patch).not.toHaveBeenCalled();
  });

  it("no name: the grid's message at Name, and nothing is sent", async () => {
    const user = userEvent.setup();
    await mount();
    await user.type(box("SKU"), "1042{Enter}{Enter}");
    expect(box("Name")).toHaveAccessibleDescription("Enter a name.");
    expect(line().getByText("Enter a name.")).toBeInTheDocument();
    expect(box("Name")).toHaveFocus();
    expect(patch).not.toHaveBeenCalled();
  });

  it("isn't there for a person who can't edit", async () => {
    role = "DRIVER";
    await mount();
    expect(screen.getByText("Cherry")).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Add a variant" })).toBeNull();
  });
});

describe("a scanner sends Enter after each code", () => {
  const codes = () => [box("SKU").value, box("Barcode").value];

  it("a name, a scan, a scan: one variant with both codes", async () => {
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Tab}");
    await user.keyboard("1042{Enter}");
    expect(patch).not.toHaveBeenCalled();
    expect(box("Barcode")).toHaveFocus();
    await user.keyboard("0400{Enter}");
    expect(sent()).toEqual([{ name: "Mint", sku: "1042", barcode: "0400", pricePerUnit: "3.00" }]);
    expect(codes()).toEqual(["", ""]);
  });

  it("no barcode: Enter at SKU, Enter again, and it is added without one", async () => {
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Tab}");
    await user.keyboard("1042{Enter}{Enter}");
    expect(sent()).toEqual([{ name: "Mint", sku: "1042", pricePerUnit: "3.00" }]);
    expect(box("Name")).toHaveFocus();
  });

  it("the barcode is there already: Enter at SKU adds", async () => {
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint");
    await user.type(box("Barcode"), "0400");
    await user.type(box("SKU"), "1042{Enter}");
    expect(sent()).toEqual([{ name: "Mint", sku: "1042", barcode: "0400", pricePerUnit: "3.00" }]);
  });

  it("the Add button, pressed from the SKU box, adds at once", async () => {
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint");
    await user.type(box("SKU"), "1042");
    await user.click(line().getByRole("button", { name: "Add" }));
    expect(sent()).toEqual([{ name: "Mint", sku: "1042", pricePerUnit: "3.00" }]);
  });
});

describe("the line says what it is doing", () => {
  const status = () => line().getByRole("status");

  it("one: adding, then added", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}");
    expect(status()).toHaveTextContent(/^Adding Mint…$/);
    await calls[0].ok();
    expect(status()).toHaveTextContent(/^Mint added$/);
    await user.type(box("Name"), "Lime{Enter}");
    expect(status()).toHaveTextContent(/^Adding Lime…$/);
  });

  it("several waiting: the rest are counted, and at the end each added one is named", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}Lime{Enter}Peach{Enter}");
    expect(status()).toHaveTextContent(/^Adding Mint and 2 more…$/);
    await calls[0].ok();
    expect(status()).toHaveTextContent(/^Adding Lime and 1 more…$/);
    await calls[1].fail(refuse("name", "Lime", "NAME_TAKEN"));
    expect(status()).toHaveTextContent(/^Adding Peach…$/);
    await calls[2].ok();
    expect(status()).toHaveTextContent(/^Mint, Peach added$/);
  });

  it("refused, or without an answer: never says added", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}");
    expect(status()).toHaveTextContent(/^Adding Mint…$/);
    await calls[0].fail(refuse("name", "Mint", "NAME_TAKEN"));
    expect(line().queryByRole("status")).toBeNull();
    await user.type(box("Name"), "Mint 2{Enter}");
    await calls[1].fail({ request: {} });
    expect(line().queryByRole("status")).toBeNull();
  });

  it("SKU and barcode equal: added all the same, and the line says it", async () => {
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Tab}");
    await user.keyboard("1042{Enter}1042{Enter}");
    expect(sent()).toEqual([{ name: "Mint", sku: "1042", barcode: "1042", pricePerUnit: "3.00" }]);
    expect(status()).toHaveTextContent(/^Mint \(SKU and barcode are the same\) added$/);
  });

  it("offline: it stays at adding until the save could go out", async () => {
    const user = userEvent.setup();
    await mount();
    act(() => onlineManager.setOnline(false));
    await user.type(box("Name"), "Mint{Enter}");
    expect(patch).not.toHaveBeenCalled();
    expect(status()).toHaveTextContent(/^Adding Mint…$/);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(status()).toHaveTextContent(/^Mint added$/));
    expect(patch).toHaveBeenCalledTimes(1);
  });
});

describe("the price is never a box that is ignored", () => {
  it("family pricing on: the family's price as text, no box", async () => {
    modes = { mixed_packs: "on" };
    const user = userEvent.setup();
    await mount();
    expect(line().getByText("Family price")).toHaveTextContent("Family price$3.00");
    expect(line().queryByLabelText("New variant Price")).toBeNull();
    await user.type(box("Name"), "Mint{Enter}");
    expect(sent()).toEqual([{ name: "Mint", pricePerUnit: "3.00" }]);
  });

  it("the setting couldn't be read: the family's price as text; a family without one keeps the box", async () => {
    get.mockRejectedValue({ response: { status: 503, data: {} } });
    const page = await mount();
    expect(line().getByText("Family price")).toBeInTheDocument();
    page.rerender(ui([CHERRY], "0"));
    expect(box("Price")).toHaveValue("");
  });
});

describe("a family sold by the box", () => {
  // The variants' own box sizes differ: the line takes the main product's.
  const six = [variantOf("v1", "Cherry", { unitsPerBox: 6 })];

  it("family pricing on: the text says the box, and the save sends it", async () => {
    modes = { mixed_packs: "on" };
    const user = userEvent.setup();
    await mount(six, "24.00", "fam1", 12);
    await user.type(box("Name"), "Mint{Enter}");
    expect(sent()).toEqual([{ name: "Mint", unitsPerBox: 12, pricePerUnit: "24.00" }]);
    expect(line().getByText("Family price")).toHaveTextContent("Family price$24.00, 12 per box");
  });

  it("family pricing off: the box is named at the price box, and the save sends it with the typed price", async () => {
    const user = userEvent.setup();
    await mount(six, "24.00", "fam1", 12);
    await user.type(box("Name"), "Mint{Enter}");
    await user.type(box("Name"), "Lime");
    await user.clear(line().getByLabelText(/^New variant Price/));
    await user.type(line().getByLabelText(/^New variant Price/), "26{Enter}");
    expect(sent()).toEqual([
      { name: "Mint", unitsPerBox: 12, pricePerUnit: "24.00" },
      { name: "Lime", unitsPerBox: 12, pricePerUnit: "26" },
    ]);
    expect(line().getByText("Price, 12 per box")).toBeInTheDocument();
  });

  it.each([[null], [1]])("box size %p: none is named and none is sent", async (size) => {
    const user = userEvent.setup();
    await mount([CHERRY], "3.00", "fam1", size);
    await user.type(box("Name"), "Mint{Enter}");
    expect(sent()).toEqual([{ name: "Mint", pricePerUnit: "3.00" }]);
    expect(line().queryByText(/per box/)).toBeNull();
  });
});

describe("one save after another", () => {
  it("three typed and entered while the server is slow, the second refused: in order, one at a time, nothing lost", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.click(box("Name"));
    await user.keyboard("Mint{Enter}Lime{Tab}1042{Enter}{Enter}Peach{Enter}Plum");
    expect(sent().map((v) => v.name)).toEqual(["Mint"]);
    await calls[0].ok();
    expect(sent().map((v) => v.name)).toEqual(["Mint", "Lime"]);
    await calls[1].fail(refuse("sku", "1042", "CODE_TAKEN"));
    expect(sent().map((v) => v.name)).toEqual(["Mint", "Lime", "Peach"]);
    await calls[2].ok();
    expect(box("Name")).toHaveValue("Plum");
    expect(line().getByRole("alert")).toHaveTextContent(
      'Lime, SKU 1042, wasn\'t added: the SKU "1042" is already used by another product.',
    );
    await user.clear(box("Name"));
    await user.type(box("Name"), "Lime{Tab}1042{Enter}{Enter}");
    await calls[3].ok();
    expect(line().queryByRole("alert")).toBeNull();
  });

  it("added under another name instead: Dismiss closes the message it names, and only that one", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}Lime{Enter}Mint 2");
    await calls[0].fail(refuse("name", "Mint", "NAME_TAKEN"));
    await calls[1].fail(refuse("name", "Lime", "NAME_TAKEN"));
    await user.click(line().getByRole("button", { name: "Dismiss Mint" }));
    expect(line().getByRole("alert")).toHaveTextContent(/^Lime wasn't added/);
    expect(box("Name")).toHaveValue("Mint 2");
    expect(box("Name")).toHaveFocus();
    expect(sent()).toHaveLength(2);
  });

  it.each([
    ["SKU", "{Tab}1042{Enter}{Enter}", "sku", "1042", "SKU 1042"],
    ["barcode", "{Tab}{Tab}0400{Enter}", "barcode", "0400", "barcode 0400"],
  ])("a refused %s: the next keys belong to the next variant", async (...row) => {
    const [, typed, field, code, named] = row;
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), `Mint${typed}`);
    await calls[0].fail(refuse(field, code, "CODE_TAKEN"));
    expect(values()).toEqual(["", "", "", "3.00"]);
    expect(box("Name")).toHaveFocus();
    await user.keyboard("Lime{Tab}1043{Enter}{Enter}");
    expect(sent()[1]).toEqual({ name: "Lime", sku: "1043", pricePerUnit: "3.00" });
    expect(line().getByRole("alert").textContent).toContain(`Mint, ${named}, wasn't added: the`);
  });

  it("a server error: the next name is its own, and the message stays", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}");
    await calls[0].fail({ response: { status: 500, data: {} } });
    await user.keyboard("Lime{Enter}");
    expect(sent()[1]).toMatchObject({ name: "Lime" });
    expect(line().getByRole("alert")).toHaveTextContent(`Mint: ${UNCONFIRMED_COPY}`);
  });

  it("a refused line whose own price was typed names it, typed on or not", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    for (const next of ["", "Lime"]) {
      await user.type(box("Name"), "Mint");
      await user.clear(box("Price"));
      await user.type(box("Price"), "5{Enter}");
      if (next) await user.keyboard(next);
      await calls[calls.length - 1].fail(refuse("name", "Mint", "NAME_TAKEN"));
      expect(values()).toEqual([next, "", "", "3.00"]);
    }
    for (const alert of line().getAllByRole("alert"))
      expect(alert).toHaveTextContent(/^Mint, price 5, wasn't added: a product/);
  });

  it("only a name, no answer: the next name is its own, and the message stays", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}");
    await calls[0].fail({ request: {} });
    await user.keyboard("Lime{Enter}");
    await calls[1].ok();
    expect(sent()[1]).toEqual({ name: "Lime", pricePerUnit: "3.00" });
    expect(line().getByRole("alert")).toHaveTextContent(`Mint: ${UNCONFIRMED_COPY}`);
  });

  it("two refused under one name: each its own message and Dismiss; a save closes only its own", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Tab}1042{Enter}{Enter}Mint{Tab}1043{Enter}{Enter}");
    await calls[0].fail(refuse("sku", "1042", "CODE_TAKEN"));
    await calls[1].fail({ request: {} });
    await user.keyboard("Mint{Tab}1043{Enter}{Enter}");
    await calls[2].ok();
    expect(line().getByRole("alert")).toHaveTextContent(/^Mint, SKU 1042, wasn't added/);
    await user.keyboard("Mint{Tab}1044{Enter}{Enter}");
    await calls[3].fail(refuse("name", "Mint", "NAME_TAKEN"));
    expect(line().getAllByRole("alert")).toHaveLength(2);
    await user.click(line().getByRole("button", { name: "Dismiss Mint, SKU 1042" }));
    expect(line().getByRole("alert")).toHaveTextContent(/^Mint, SKU 1044, wasn't added/);
  });

  it("several conflicts: every sentence, each with the product it is about", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Tab}1042{Enter}{Enter}");
    const both = refuse("name", "Mint", "NAME_TAKEN");
    both.response.data.rows = [
      { ...both.response.data.rows[0], conflictProductId: "p1" },
      { row: 0, field: "sku", value: "1042", reason: "CODE_TAKEN", conflictProductId: "p2" },
    ] as never;
    await calls[0].fail(both);
    expect(line().getByRole("alert")).toHaveTextContent(
      'Mint, SKU 1042, wasn\'t added: a product named "Mint" already exists. View product The SKU "1042" is already used by another product. View product',
    );
    const links = line().getAllByRole("link", { name: "View product" });
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/products/p1", "/products/p2"]);
  });

  const TAKEN = refuse("name", "Mint", "NAME_TAKEN");
  const LOST = `: ${UNCONFIRMED_COPY}`;
  const NOT = ', wasn\'t added: a product named "Mint" already exists.';
  it.each([
    [
      "lost answer, both codes",
      "1042{Enter}0400{Enter}",
      { request: {} },
      "SKU 1042, barcode 0400",
      LOST,
    ],
    ["taken name, both codes", "1042{Enter}0400{Enter}", TAKEN, "SKU 1042, barcode 0400", NOT],
    ["lost answer, own price", "{Tab}{Tab}5{Enter}", { request: {} }, "price 5", LOST],
    ["taken name, own price", "{Tab}{Tab}5{Enter}", TAKEN, "price 5", NOT],
  ])("%s: the next name takes nothing over, and the message stays", async (...row) => {
    const [, typed, err, what, why] = row;
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Tab}");
    await user.keyboard(typed);
    await calls[0].fail(err);
    expect(values()).toEqual(["", "", "", "3.00"]);
    expect(box("Name")).toHaveFocus();
    await user.keyboard("Lime{Enter}");
    expect(sent()[1]).toEqual({ name: "Lime", pricePerUnit: "3.00" });
    await calls[1].ok();
    expect(line().getByRole("status")).toHaveTextContent(/^Lime added$/);
    expect(line().getByRole("alert").textContent).toContain(`Mint, ${what}${why}`);
    await user.click(line().getByRole("button", { name: `Dismiss Mint, ${what}` }));
    expect(line().queryByRole("alert")).toBeNull();
  });

  it("the cursor is elsewhere when the refusal comes: it stays there", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}");
    const edit = screen.getByRole("button", { name: "Edit variants" });
    edit.focus();
    await calls[0].fail(refuse("name", "Mint", "NAME_TAKEN"));
    expect(line().getByRole("alert")).toHaveTextContent(/^Mint wasn't added/);
    expect(edit).toHaveFocus();
  });

  it("Enter twice on the same words sends one", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}{Enter}");
    await calls[0].ok();
    expect(sent()).toHaveLength(1);
    expect(line().queryByRole("alert")).toBeNull();
  });

  it("the first try was saved but its answer was lost: the list is read again, and a second press meets the name", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}");
    expect(listRead).toHaveBeenCalledTimes(1);
    await calls[0].fail({ request: {} });
    await waitFor(() => expect(listRead).toHaveBeenCalledTimes(2));
    expect(line().getByRole("alert")).toHaveTextContent(`Mint: ${UNCONFIRMED_COPY}`);
    expect(values()).toEqual(["", "", "", "3.00"]);
    await user.keyboard("Mint{Enter}");
    await calls[1].fail(refuse("name", "Mint", "NAME_TAKEN"));
    expect(line().getAllByRole("alert")[1]).toHaveTextContent(
      'Mint wasn\'t added: a product named "Mint" already exists.',
    );
    expect(sent()).toHaveLength(2);
  });

  it("a lost answer while the person typed on doesn't claim that it wasn't added", async () => {
    const calls = slow();
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}Li{Tab}10");
    await calls[0].fail({ request: {} });
    expect(line().getByRole("alert")).toHaveTextContent(`Mint: ${UNCONFIRMED_COPY}`);
    expect(values()).toEqual(["Li", "10", "", "3.00"]);
    expect(box("SKU")).toHaveFocus();
  });

  it("any other refusal is said in the list, never with the server's own text", async () => {
    patch.mockRejectedValue({ response: { status: 400, data: { message: "raw text" } } });
    const user = userEvent.setup();
    await mount();
    await user.type(box("Name"), "Mint{Enter}");
    expect(await line().findByRole("alert")).toHaveTextContent(
      "Mint wasn't added: something went wrong. Please try again.",
    );
    expect(box("Name")).toHaveValue("");
  });

  it("a save still waiting goes to the family it was typed under", async () => {
    const calls = slow();
    const user = userEvent.setup();
    const page = await mount();
    await user.type(box("Name"), "Mint{Enter}Lime{Enter}Pea");
    page.rerender(ui([variantOf("w1", "Red")], "9.00", "fam2"));
    await calls[0].ok();
    expect(patch.mock.calls.map(([url]) => url)).toEqual([
      "/products/fam1/variants",
      "/products/fam1/variants",
    ]);
    expect(box("Name")).toHaveValue("");
  });
});

describe("with Edit variants open", () => {
  it("the new row joins the grid; a price typed before the add is saved after it", async () => {
    const user = userEvent.setup();
    const page = await mount();
    await user.click(screen.getByRole("button", { name: "Edit variants" }));
    const price = screen.getByLabelText("Variant 1 price");
    await user.clear(price);
    await user.type(price, "1.75");
    await user.type(box("Name"), "Apple{Enter}");
    // The server lists by name, so the new one comes back first.
    page.rerender(ui([variantOf("v0", "Apple", { pricePerUnit: "3.00" }), CHERRY]));
    expect(screen.getByLabelText("Variant 1 price")).toHaveValue("1.75");
    expect(screen.getByLabelText("Variant 2 name")).toHaveValue("Apple");
    await user.click(screen.getByRole("button", { name: "Save variants" }));
    expect(patch.mock.calls[1][1]).toEqual({ update: [{ id: "v1", pricePerUnit: "1.75" }] });
  });
});
