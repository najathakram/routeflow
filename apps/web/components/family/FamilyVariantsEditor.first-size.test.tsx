import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useQuery } from "@tanstack/react-query";
import { Providers } from "@/app/providers";
import { apiClient } from "@/lib/api-client";
import { FamilyVariantsEditor } from "./FamilyVariantsEditor";

/**
 * W-3356 G2: a first box size typed in the family grid. Nobody has to answer; "Save box size" saves the size and the
 * answer at once through the product's own save. `db` is the server: a read gives it, a save writes it.
 */
const toast = jest.fn();
const patch = jest.fn();
let db: Record<string, any>;
let productSave: (id: string, body: any) => Promise<unknown>;

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "TENANT_ADMIN" } }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    patch: (...a: unknown[]) => patch(...a),
    get: async (url: string) => {
      const id = url.split("/")[2];
      if (url === "/products/fam1") return { data: { variants: Object.values(db) } };
      return { data: url.startsWith("/products/") ? { ...db[id] } : {} };
    },
  },
}));

const refusal = (code: string, more: object = {}) =>
  Object.assign(new Error("Request failed"), {
    response: { status: 409, data: { code, ...more } },
  });
const variant = (id: string, name: string, over: object = {}) => ({
  id,
  name: `Cola ${name}`,
  variantName: name,
  unit: "each",
  unitsPerBox: null,
  pricePerUnit: "15.00",
  standardCost: null,
  averageCost: null,
  currentStock: "5",
  isActive: true,
  ...over,
});
/** The product's own save: today's 409 first, then the stock times the size. */
const asked = async (id: string, body: any) => {
  if (!body.packReading) throw refusal("PACK_READING_REQUIRED");
  const by = body.packReading === "box" ? body.unitsPerBox : 1;
  const currentStock = String(Number(db[id].currentStock) * by);
  db[id] = { ...db[id], unitsPerBox: body.unitsPerBox, currentStock };
  return { data: db[id] };
};

function Page() {
  const { data } = useQuery({
    queryKey: ["products", "fam1"],
    queryFn: () => apiClient.get("/products/fam1").then((r: any) => r.data),
  });
  return data ? <FamilyVariantsEditor familyId="fam1" variants={data.variants} /> : null;
}
const edit = () => fireEvent.click(screen.getByRole("button", { name: "Edit variants" }));
const mount = async (...variants: any[]) => {
  db = Object.fromEntries(variants.map((v) => [v.id, v]));
  render(
    <Providers>
      <Page />
    </Providers>,
  );
  await screen.findByRole("button", { name: "Edit variants" });
  edit();
};
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const size = (row: number, value: string) => type(`Variant ${row} pieces per box`, value);
const cell = (label: string) => screen.getByLabelText<HTMLInputElement>(label).value;
const button = (name: string) => screen.getByRole("button", { name });
const press = () => fireEvent.click(button("Save box size"));
const answer = async (which: "box" | "piece") =>
  fireEvent.click(await screen.findByTestId(`pack-reading-${which}`));
const SAVED = "Box size 12 is saved, stock is 60. Cancel keeps it.";
const UNANSWERED =
  "Cherry: stock stays 5 and now counts as pieces. If those were boxes, open Cherry, clear Pieces per box, save, enter 12 again and choose Boxes.";
const PRICE =
  "Cherry: $15.00 is now the price of a box of 12. If it was for one piece, first check the standing orders and open orders with Cherry: 10 there now counts as 10 boxes. Then change the price.";
const BOTH = `${UNANSWERED}\n${PRICE}`;
/** Presses Save variants and gives the bodies the grid's own route got. */
const saveGrid = async () => {
  await waitFor(() => expect(button("Save variants")).toBeEnabled());
  fireEvent.click(button("Save variants"));
  await screen.findByRole("button", { name: "Edit variants" });
  return patch.mock.calls.filter(([url]) => url === "/products/fam1/variants").map(([, b]) => b);
};
const productSaves = () => patch.mock.calls.filter(([url]) => url === "/products/v1");

beforeEach(() => {
  jest.clearAllMocks();
  productSave = asked;
  patch.mockImplementation(async (url: string, body: any) => {
    if (url !== "/products/fam1/variants") return productSave(url.split("/")[2], body);
    // The server says which variants had no size until this save, and the stock and price they hold.
    const firstSizes = (body.update ?? [])
      .filter((u: any) => u.unitsPerBox > 1 && !(db[u.id].unitsPerBox > 1))
      .map(({ id, unitsPerBox, pricePerUnit: typed }: any) => {
        const { variantName: name, unit, currentStock, pricePerUnit } = db[id];
        const price = typed === undefined ? pricePerUnit : null;
        return { id, name, unit, unitsPerBox, currentStock, pricePerUnit: price };
      });
    for (const u of body.update ?? []) db[u.id] = { ...db[u.id], ...u };
    return { data: { firstSizes } };
  });
});

describe("the line in the row", () => {
  it("stands at a first size only, and only where there is stock or a cost", async () => {
    await mount(
      variant("v1", "Cherry"),
      variant("v2", "Lime", { unitsPerBox: 6 }),
      variant("v3", "Plum", { currentStock: "0" }),
    );
    expect(screen.queryByText(/boxes or pieces\?/)).toBeNull();
    [1, 2, 3].forEach((row) => size(row, "12"));
    expect(screen.getAllByText("5 in stock: boxes or pieces?")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Save box size" })).toHaveLength(1);
    size(1, "1");
    expect(screen.queryByRole("button", { name: "Save box size" })).toBeNull();
  });

  it("no stock, only a cost: it asks about the cost", async () => {
    await mount(variant("v1", "Cherry", { currentStock: "0", averageCost: "12" }));
    size(1, "12");
    expect(screen.getByText("Cost $12.00: for a box or for one piece?")).toBeInTheDocument();
  });
});

describe("a flavor made in New family: no stock, and only the standard cost is filled", () => {
  const made = variant("v1", "Cherry", { currentStock: "0", standardCost: "12.00" });

  it("the row asks about the 12.00, and one answer goes with the size", async () => {
    await mount(made);
    size(1, "12");
    expect(screen.getByText("Cost $12.00: for a box or for one piece?")).toBeInTheDocument();
    press();
    expect(
      await screen.findByText("Your cost is $12.00. For a box of 12, or for one piece?"),
    ).toBeInTheDocument();
    await answer("box");
    await waitFor(() => expect(productSaves()).toHaveLength(2));
    expect(productSaves()[1][1]).toMatchObject({ unitsPerBox: 12, packReading: "box" });
    expect(productSaves()[1][1]).not.toHaveProperty("costAnswer");
  });

  it("not pressed: the message says so", async () => {
    await mount(made);
    size(1, "12");
    await saveGrid();
    expect(toast.mock.calls.at(-1)[0].description).toContain(
      "Cherry: stock and cost stay and now count as pieces.",
    );
  });
});

describe("a size and a cost of 1.00 typed together, then Save variants", () => {
  const TYPED =
    "Doing that also changes the cost you just typed. If it was for one piece, enter it again afterwards.";
  const saveBoth = async (over: object) => {
    await mount(variant("v1", "Cherry", over));
    size(1, "12");
    type("Variant 1 cost", "1.00");
    expect(await saveGrid()).toEqual([
      { update: [{ id: "v1", unitsPerBox: 12, standardCost: "1.00" }] },
    ]);
    return toast.mock.calls.at(-1)[0].description;
  };

  it("only a standard cost held: the 12.00 is gone, so nobody is sent to A box, which makes it $0.08", async () => {
    expect(await saveBoth({ currentStock: "0", standardCost: "12.00" })).toBe(PRICE);
  });

  it("5 in stock: Boxes divides the 1.00 too, and the message says so", async () => {
    expect(await saveBoth({ standardCost: "12.00" })).toBe(`${UNANSWERED}\n${TYPED}\n${PRICE}`);
  });

  it("an average cost held: that one stays and is named, and the 1.00 has to be entered again", async () => {
    const said = await saveBoth({ currentStock: "0", averageCost: "12", standardCost: "12.00" });
    expect(said).toContain("stock and cost stay and now count as pieces.");
    expect(said).toContain(`choose A box.\n${TYPED}\n`);
  });

  it("the row's button with A box, then Save variants: the typed 1.00 is what is saved", async () => {
    await mount(variant("v1", "Cherry", { currentStock: "0", standardCost: "12.00" }));
    size(1, "12");
    type("Variant 1 cost", "1.00");
    press();
    await answer("box");
    await screen.findByText(/Box size 12 is saved/);
    expect(await saveGrid()).toEqual([{ update: [{ id: "v1", standardCost: "1.00" }] }]);
  });
});

it("at the keyboard: 12, Tab, 15.50, Tab, 4.00 fills size, price and cost; the button comes after them", async () => {
  await mount(variant("v1", "Cherry", { pricePerUnit: "", standardCost: "" }));
  const user = userEvent.setup();
  await user.click(screen.getByLabelText("Variant 1 pieces per box"));
  await user.keyboard("12{Tab}15.50{Tab}4.00");
  expect(button("Save box size")).toBeInTheDocument();
  expect(["pieces per box", "price", "cost"].map((c) => cell(`Variant 1 ${c}`))).toEqual([
    "12",
    "15.50",
    "4.00",
  ]);
  await user.tab();
  expect(button("Save box size")).toHaveFocus();
});

describe("not pressed", () => {
  it("the same save as before, and the message says what the 5 now means", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    expect(await saveGrid()).toEqual([{ update: [{ id: "v1", unitsPerBox: 12 }] }]);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Variants saved (0 added, 1 changed)",
        description: BOTH,
      }),
    );
  });

  it("two rows: one sentence names both", async () => {
    await mount(variant("v1", "Cherry"), variant("v2", "Lime"));
    size(1, "12");
    size(2, "6");
    await saveGrid();
    expect(toast.mock.calls[0][0].description).toBe(
      "Cherry, Lime: stock and cost stay and now count as pieces. If those were boxes, open each one, clear Pieces per box, save, enter the size again and choose Boxes.\nCherry, Lime: each price is now the price of a whole box. If it was for one piece, first check the standing orders and open orders with them: 10 there now counts as 10 boxes. Then change the price.",
    );
  });

  it("only a cost: the message names the question's own button, A box", async () => {
    const costOnly = { currentStock: "0", averageCost: "12", pricePerUnit: "0" };
    await mount(variant("v1", "Cherry", costOnly));
    size(1, "12");
    press();
    const box = (await screen.findByTestId("pack-reading-box")).textContent;
    expect(box).toBe("A box");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("pack-reading-box")).toBeNull());
    await saveGrid();
    expect(toast.mock.calls.at(-1)[0].description).toContain(`and choose ${box}.`);
  });

  it("one with stock and one with only a cost: both buttons are named", async () => {
    const costOnly = { currentStock: "0", averageCost: "12", pricePerUnit: "0" };
    await mount(variant("v1", "Cherry", { pricePerUnit: "0" }), variant("v2", "Lime", costOnly));
    size(1, "12");
    size(2, "6");
    await saveGrid();
    expect(toast.mock.calls.at(-1)[0].description).toMatch(
      /size again and choose Boxes or A box\.$/,
    );
  });

  it("a colleague set 16.00 meanwhile: the message says 16.00", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    db.v1 = { ...db.v1, pricePerUnit: "16.00" };
    await saveGrid();
    expect(toast.mock.calls.at(-1)[0].description).toBe(BOTH.replace("$15.00", "$16.00"));
  });

  it("a price typed in the same save: only the stock sentence", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    type("Variant 1 price", "20.00");
    await saveGrid();
    expect(toast.mock.calls.at(-1)[0].description).toBe(UNANSWERED);
  });

  it("a colleague set 12 and answered Boxes meanwhile: nothing is said, 60 stay 60", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    db.v1 = { ...db.v1, unitsPerBox: 12, currentStock: "60" };
    expect(await saveGrid()).toEqual([{ update: [{ id: "v1", unitsPerBox: 12 }] }]);
    expect(db.v1.currentStock).toBe("60");
    expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
  });

  it("one sold meanwhile: the message names the 4 the server holds", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    db.v1 = { ...db.v1, currentStock: "4" };
    await saveGrid();
    expect(toast.mock.calls.at(-1)[0].description).toBe(BOTH.replace("stays 5", "stays 4"));
  });

  it("a save without a first size says nothing about stock", async () => {
    await mount(variant("v1", "Cherry", { unitsPerBox: 6 }));
    size(1, "12");
    await saveGrid();
    expect(toast.mock.calls[0][0].description).toBeUndefined();
  });
});

describe("two saves on one product", () => {
  it("'Save box size', then 'Save variants' with 12 still in the cell: neither the size nor the old price is sent", async () => {
    await mount(variant("v1", "Cherry"), variant("v2", "Lime"));
    // Price and cost are other ones by the time the answer comes.
    productSave = async (id, body) => {
      await asked(id, body);
      db[id] = { ...db[id], pricePerUnit: "75.00", standardCost: "1.25" };
      return { data: db[id] };
    };
    size(1, "12");
    press();
    await answer("box");
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
    const sent = { unitsPerBox: 12, expectedUnit: "each", expectedUnitsPerBox: null };
    expect(productSaves().map(([, b]) => b)).toEqual([
      expect.objectContaining(sent),
      expect.objectContaining({ ...sent, packReading: "box" }),
    ]);
    expect([cell("Variant 1 price"), cell("Variant 1 cost")]).toEqual(["75.00", "1.25"]);
    type("Variant 2 price", "16.00");
    expect(await saveGrid()).toEqual([{ update: [{ id: "v2", pricePerUnit: "16.00" }] }]);
    expect(db.v1).toMatchObject({ unitsPerBox: 12, currentStock: "60", pricePerUnit: "75.00" });
    expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
  });

  it("the same, but 10 typed after it: 10 is saved as a change of size, and 60 stay 60", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    press();
    await answer("box");
    await screen.findByText(SAVED);
    size(1, "10");
    expect(await saveGrid()).toEqual([{ update: [{ id: "v1", unitsPerBox: 10 }] }]);
    expect(db.v1).toMatchObject({ unitsPerBox: 10, currentStock: "60" });
    expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
  });

  it("the fresh read shows 12 already: no question, no second save, 'Box size 12 is saved'", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    db.v1 = { ...db.v1, unitsPerBox: 12, currentStock: "60" };
    press();
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pack-reading-box")).toBeNull();
  });

  it("the answer is lost, then 'Save variants': 12 over 12, and nobody is told 'stock stays 5'", async () => {
    await mount(variant("v1", "Cherry"));
    productSave = async (id, body) => {
      await asked(id, body);
      throw new Error("Network Error");
    };
    size(1, "12");
    press();
    await answer("box");
    await waitFor(() => expect(toast).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(/boxes or pieces\?/)).toBeNull());
    expect(await saveGrid()).toEqual([{ update: [{ id: "v1", unitsPerBox: 12 }] }]);
    expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
    expect(db.v1.currentStock).toBe("60");
  });

  it("a colleague saved 10 in between: nothing asked or saved, 'Save variants' then writes 12", async () => {
    await mount(variant("v1", "Cherry"));
    size(1, "12");
    db.v1 = { ...db.v1, unitsPerBox: 10 };
    press();
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Cherry already has a box size: 10." }),
      ),
    );
    expect(patch).not.toHaveBeenCalled();
    expect(cell("Variant 1 pieces per box")).toBe("12");
    await waitFor(() => expect(screen.queryByText(/boxes or pieces\?/)).toBeNull());
    expect(await saveGrid()).toEqual([{ update: [{ id: "v1", unitsPerBox: 12 }] }]);
    expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
  });

  it("while one save runs, the other button is off", async () => {
    await mount(variant("v1", "Cherry"), variant("v2", "Lime"));
    size(1, "12");
    let finish = () => {};
    productSave = (id, body) =>
      body.packReading
        ? new Promise((done) => {
            finish = () => done(asked(id, body));
          })
        : asked(id, body);
    press();
    await answer("box");
    await waitFor(() => expect(button("Save variants")).toBeDisabled());
    expect(button("Cancel")).toBeDisabled();
    await act(async () => finish());
    await screen.findByText(SAVED);

    size(2, "6");
    patch.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(button("Save variants"));
    await waitFor(() => expect(button("Save box size")).toBeDisabled());
  });
});

it("other typed cells are still there after the button, also one of the same row", async () => {
  await mount(variant("v1", "Cherry"), variant("v2", "Lime"));
  size(1, "12");
  type("Variant 1 price", "20.00");
  type("Variant 2 SKU", "L-2");
  press();
  await answer("box");
  await screen.findByText(SAVED);
  expect([cell("Variant 1 price"), cell("Variant 2 SKU")]).toEqual(["20.00", "L-2"]);
  const update = [
    { id: "v1", pricePerUnit: "20.00" },
    { id: "v2", sku: "L-2" },
  ];
  expect(await saveGrid()).toEqual([{ update }]);
});

it("Cancel after the button: 12 and 60 stay, the other cells go back", async () => {
  await mount(variant("v1", "Cherry"));
  size(1, "12");
  press();
  await answer("box");
  await screen.findByText(SAVED);
  expect(button("Close")).toBeInTheDocument();
  type("Variant 1 price", "20.00");
  fireEvent.click(button("Cancel"));
  edit();
  expect([cell("Variant 1 pieces per box"), cell("Variant 1 price")]).toEqual(["12", "15.00"]);
  expect(db.v1.currentStock).toBe("60");
  expect(screen.queryByText(SAVED)).toBeNull();
});

it("closing the question saves nothing, and the typed 12 stays", async () => {
  await mount(variant("v1", "Cherry"));
  size(1, "12");
  press();
  await screen.findByTestId("pack-reading-box");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(screen.queryByTestId("pack-reading-box")).toBeNull());
  expect(db.v1).toMatchObject({ unitsPerBox: null, currentStock: "5" });
  expect(cell("Variant 1 pieces per box")).toBe("12");
  expect(button("Save box size")).toBeEnabled();
});

it("Boxes refused: the message is shown and 'Save variants' still saves", async () => {
  await mount(variant("v1", "Cherry"));
  productSave = async (id, body) => {
    if (body.packReading) throw refusal("PACK_OPEN_LINES", { orderNumber: "ORD-1" });
    return asked(id, body);
  };
  size(1, "12");
  press();
  await answer("box");
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("ORD-1") }),
    ),
  );
  expect(cell("Variant 1 pieces per box")).toBe("12");
  expect(await saveGrid()).toEqual([{ update: [{ id: "v1", unitsPerBox: 12 }] }]);
  expect(toast.mock.calls.at(-1)[0].description).toBe(BOTH);
});
