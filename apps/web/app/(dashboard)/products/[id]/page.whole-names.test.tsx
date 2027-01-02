import * as React from "react";
import { act, cleanup, render, screen, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { variantNameSave } from "@routeflow/pricing";
import ProductDetailPage from "./page";

/**
 * W-3743: the page shows and keeps a product's complete name. Mounts the real page (children and network mocked).
 */
const mutate = jest.fn();
const toast = jest.fn();
const base = { unit: "each", pricePerUnit: "1.00", isActive: true, images: [], variants: [] };
const FAMILY = { ...base, id: "p1", name: "Acme Bar 20K", parentProductId: null };
const inFamily = { ...base, parentProductId: "p1", parent: { id: "p1", name: "Acme Bar 20K" } };
const MARKED = {
  ...inFamily,
  id: "v1",
  name: "Acme Bar 15K - Mint",
  variantName: "Mint",
  nameIsWhole: true,
};
const SHORT = { ...inFamily, id: "v2", name: "Lime", variantName: "Lime", nameIsWhole: false };
const ALONE = { ...base, id: "s1", name: "Acme Bar 15K 5CT - Berry", parentProductId: null };
let current: Record<string, unknown> = MARKED;
/** More products of the family "Acme Bar 20K". */
let others: Record<string, unknown>[] = [];

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: (current as { id: string }).id }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("next/link", () => ({ __esModule: true, default: (p: any) => <a {...p} /> }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: (...a: unknown[]) => toast(...a) }),
  useOptionalToast: () => ({ toast: (...a: unknown[]) => toast(...a) }),
}));
jest.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { role: "OPERATOR" } }),
  useOptionalAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProduct: () => ({ data: current, isLoading: false }),
  useProducts: () => ({ data: { data: [FAMILY, MARKED, SHORT, ALONE, ...others] } }),
  useUpdateProduct: () => ({ mutate, isPending: false }),
  useUploadProductImages: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteProductImage: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateProduct: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/cost-history", () => ({ useCostHistory: () => ({ data: [] }) }));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
  useRegulatedTemplates: () => ({ data: [] }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: undefined }) }));
jest.mock("@/lib/api/tobacco", () => ({
  TOBACCO_ADDON: "tobacco",
  useHasAddon: () => false,
}));
// This suite answers every read with a bare list, which the labels card cannot draw.
jest.mock("./ProductLabelsCard", () => ({ ProductLabelsCard: () => null }));
jest.mock("@/lib/api/addons", () => ({ MSRP_ADDON: "msrp" }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: [] }), patch: jest.fn() },
}));

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ProductDetailPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mutate.mockReset();
  toast.mockReset();
  others = [];
});
// The sticky edit bar renders its own Save; target the header one.
const headerSave = () =>
  screen
    .getAllByRole("button", { name: /^save/i })
    .find((b) => !b.closest('[data-testid="sticky-edit-bar"]'))!;

const edit = (product: Record<string, unknown>) => {
  current = product;
  mount();
  fireEvent.click(screen.getAllByTitle("Edit product")[0]);
};
const field = (label: string) =>
  label === "Variant of"
    ? screen.getByText("None (standalone product)").closest("select")!
    : label === "Description"
      ? screen.getByText(label).parentElement!.querySelector("textarea")!
      : screen.getByLabelText(label);
const type = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const saved = () => {
  fireEvent.click(headerSave());
  return mutate.mock.calls[0][0] as Record<string, unknown>;
};
/** The line under the flavor field, as one text. */
const line = () => screen.queryByTestId("name-after-save")?.textContent ?? null;

describe("W-3743: a marked product in edit mode", () => {
  it("has its complete name in a normal field, says nothing new and sends no name when nothing changed", () => {
    edit(MARKED);
    expect(screen.getByLabelText("Product name")).toHaveValue("Acme Bar 15K - Mint");
    expect(line()).toBeNull();
    expect(saved().name).toBeUndefined();
  });

  it("shows the new complete name before Save when the name ends with the flavor", () => {
    edit(MARKED);
    type("Flavor / variety", "Berry");
    expect(line()).toBe("Name will be: Acme Bar 15K - Berry");
    expect(saved()).toMatchObject({ name: "Berry", variantName: "Berry" });
  });

  it("says the name stays when it does not end with the flavor", () => {
    edit({ ...MARKED, name: "Acme Mint Bar 15K" });
    type("Flavor / variety", "Berry");
    expect(line()).toBe("The name stays as it is. You can change it above.");
  });

  it("says the name when only the flavor was typed as the name, which is not kept", () => {
    edit(MARKED);
    type("Product name", "Mint");
    expect(line()).toBe("Name will be: Acme Bar 15K - Mint");
  });

  it("sends a typed name as typed", () => {
    edit(MARKED);
    type("Product name", "Acme Bar 15K 5CT - Mint");
    expect(saved().name).toBe("Acme Bar 15K 5CT - Mint");
  });
});

describe("W-3743: an old short product in edit mode", () => {
  it("keeps the grey family and flavor name, and sends a new flavor as the name too, so it is checked", () => {
    edit(SHORT);
    expect(screen.queryByLabelText("Product name")).toBeNull();
    type("Flavor / variety", "Berry");
    expect(line()).toBe("Name will be: Acme Bar 20K - Berry");
    expect(saved()).toMatchObject({ name: "Berry", variantName: "Berry" });
  });

  it("keeps the flavor edit when the family is not in the page's product list", () => {
    edit({ ...SHORT, parentProductId: "p9", parent: { id: "p9", name: "Acme Pod" } });
    type("Flavor / variety", "Berry");
    expect(line()).toBe("Name will be: Acme Pod - Berry");
    expect(saved()).toMatchObject({ name: "Berry", variantName: "Berry" });
  });
});

describe("W-3743: the line is what the server stores from the body the page sends", () => {
  /** Line and saved name of one edit, the name through the server's own rule. */
  const run = (product: Record<string, unknown>, fields: Record<string, string>) => {
    edit(product);
    for (const [label, value] of Object.entries(fields)) type(label, value);
    const said = line();
    const body = saved();
    const { name, variantName } = body;
    const moves = body.parentProductId !== product.parentProductId;
    const stored = variantNameSave(
      product as never,
      "Acme Bar 20K",
      { name, variantName } as never,
      moves,
    );
    return { said, body, name: stored.names.name };
  };
  const OUTSIDE = { ...ALONE, name: "Acme Bar 15K 5CT - Mint" };
  const MOVED = {
    ...MARKED,
    name: "Acme Bar 20K - Mint",
    parentProductId: "p9",
    parent: { id: "p9", name: "Acme Pod" },
  };

  it("joining with a typed name and no flavor keeps the typed name", () => {
    const r = run(OUTSIDE, { "Variant of": "p1", "Product name": "Acme Bar 20K - Mint" });
    expect(r.body).toMatchObject({ name: "Acme Bar 20K - Mint", variantName: "" });
    expect(r.said).toBe("Name will be: Acme Bar 20K - Mint");
    expect(r.name).toBe("Acme Bar 20K - Mint");
  });

  it("moving to another family with a typed name: the flavor follows the typed ending", () => {
    const r = run(MOVED, { "Variant of": "p1", "Product name": "Acme Bar 20K - Berry" });
    expect(r.said).toBe("Name will be: Acme Bar 20K - Berry");
    expect(r.name).toBe("Acme Bar 20K - Berry");
  });

  it.each([
    ["joins, nothing typed", OUTSIDE, {}, "Acme Bar 15K 5CT - Mint"],
    ["joins with a flavor", OUTSIDE, { "Flavor / variety": "Berry" }, "Acme Bar 15K 5CT - Mint"],
    ["moves with a new flavor", MOVED, { "Flavor / variety": "Berry" }, "Acme Bar 20K - Berry"],
    ["moves, flavor emptied", MOVED, { "Flavor / variety": "" }, "Acme Bar 20K - Mint"],
  ])("%s", (_case, product, fields, name) => {
    const r = run(product, { "Variant of": "p1", ...fields });
    expect(r.name).toBe(name);
    const stays = "The name stays as it is. You can change it above.";
    expect(r.said).toBe(name === product.name ? stays : `Name will be: ${name}`);
  });
});

describe("W-3743: the Edit variant window", () => {
  const NO_FLAVOR = { ...MARKED, id: "v4", name: "Acme Bar Mint 15K", variantName: null };
  const save = (variant: Record<string, unknown>, flavor: string | null, price?: string) => {
    current = { ...FAMILY, variantName: "Original", variants: [variant] };
    mount();
    fireEvent.click(screen.getByTitle("Edit variant"));
    const dialog = within(
      screen.getByPlaceholderText(/Chocolate/).closest<HTMLElement>("[role='dialog']")!,
    );
    if (flavor)
      fireEvent.change(screen.getByPlaceholderText(/Chocolate/), { target: { value: flavor } });
    if (price) fireEvent.change(dialog.getAllByDisplayValue("1")[0], { target: { value: price } });
    fireEvent.click(dialog.getByRole("button", { name: "Save Changes" }));
    return mutate.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
  };

  it("sends a changed flavor as the name too, so a taken one is refused", () => {
    expect(save(SHORT, "Mint 5ct")).toMatchObject({ name: "Mint 5ct", variantName: "Mint 5ct" });
  });

  it("sends no name with a price alone", () => {
    const body = save(SHORT, null, "2");
    expect(body).toMatchObject({ pricePerUnit: "2" });
    expect(body?.name).toBeUndefined();
  });

  it("saves the price of a product that has no flavor", () => {
    const body = save(NO_FLAVOR, null, "2");
    expect(body).toMatchObject({ id: "v4", pricePerUnit: "2" });
    expect(body?.name ?? body?.variantName).toBeUndefined();
  });
});

it("the Edit variant window says which flavor is taken, in the server's words", () => {
  const message = 'A variant named "Mint 5ct" already exists for this product';
  mutate.mockImplementation((_p: unknown, opts: { onError: (e: unknown) => void }) =>
    opts.onError({ response: { status: 409, data: { message } } }),
  );
  current = { ...FAMILY, variantName: "Original", variants: [SHORT] };
  mount();
  fireEvent.click(screen.getByTitle("Edit variant"));
  fireEvent.change(screen.getByPlaceholderText(/Chocolate/), { target: { value: "Mint 5ct" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  expect(toast.mock.calls[0][0].description).toBe(message);
});

it("a product joining a family keeps its name, and the window says so before the link", () => {
  const link = (flavor: string) => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: /make variant of/i }));
    fireEvent.change(document.querySelector("select:not(#costing-method-select)")!, {
      target: { value: "p1" },
    });
    fireEvent.change(screen.getByPlaceholderText(/Chocolate/), { target: { value: flavor } });
  };
  current = ALONE;
  link("Berry");
  expect(line()).toBe("Name will be: Acme Bar 15K 5CT - Berry");
  // "<family> - X" that doesn't say the flavor takes the flavor's name when it joins.
  cleanup();
  current = { ...ALONE, name: "Acme Bar 20K - Mint" };
  link("Mint plain");
  expect(line()).toBe("Name will be: Acme Bar 20K - Mint plain");
});

describe("W-3743: the family already has a product of this name", () => {
  const NAME = "Acme Bar 15K 5CT - Mint";
  const HOLDER = { ...MARKED, id: "v9", name: NAME };
  const TWIN = { ...ALONE, name: NAME };
  const STAYS = "The name stays as it is. You can change it above.";
  const join = (typed?: string) => {
    edit(TWIN);
    type("Variant of", "p1");
    type("Flavor / variety", "Mint");
    if (typed) type("Product name", typed);
  };
  /** The answer of a save whose name was taken: the row as stored. */
  const answer = { name: "Mint", variantName: "Mint", nameIsWhole: false, keptShortName: true };
  const answers = () =>
    mutate.mockImplementation((_p: unknown, opts: { onSuccess: (d: unknown) => void }) =>
      opts.onSuccess(answer),
    );
  const CALLED = 'This product is now called "Acme Bar 20K - Mint".';

  it("the page says the family's name and the flavor, before and after Save", () => {
    others = [HOLDER];
    join();
    expect(line()).toBe("Name will be: Acme Bar 20K - Mint");
    answers();
    saved();
    expect(toast.mock.calls[0][0].description).toBe(CALLED);
  });

  it("so does the make variant window", () => {
    others = [HOLDER];
    current = TWIN;
    mount();
    fireEvent.click(screen.getByRole("button", { name: /make variant of/i }));
    fireEvent.change(document.querySelector("select:not(#costing-method-select)")!, {
      target: { value: "p1" },
    });
    fireEvent.change(screen.getByPlaceholderText(/Chocolate/), { target: { value: "Mint" } });
    expect(line()).toBe("Name will be: Acme Bar 20K - Mint");
  });

  it("an old short product holds its name by its label", () => {
    others = [{ ...SHORT, id: "v8", name: "Acme Bar 15K 5CT", variantName: null }];
    edit({ ...ALONE, name: "Acme Bar 20K - Acme Bar 15K 5CT", variantName: "15K" });
    type("Variant of", "p1");
    expect(line()).toBe("Name will be: Acme Bar 20K - 15K");
  });

  it.each([
    ["turned off", { ...HOLDER, isActive: false }],
    ["in another family", { ...HOLDER, parentProductId: "p9" }],
  ])("a product %s takes no name", (_case, other) => {
    others = [other];
    join();
    expect(line()).toBe(STAYS);
  });

  it("a typed name is not replaced: the server refuses it when it is taken", () => {
    others = [HOLDER, { ...HOLDER, id: "v7", name: "Acme Bar 9K - Mint" }];
    join("Acme Bar 9K - Mint");
    expect(line()).toBe("Name will be: Acme Bar 9K - Mint");
  });
});

it.each(["", "  "])("an emptied name (%j) counts as not typed: the stored name stays", (blank) => {
  edit(MARKED);
  type("Product name", blank);
  expect(line()).toBeNull();
  type("Flavor / variety", "Berry");
  expect(line()).toBe("Name will be: Acme Bar 15K - Berry");
  expect(saved()).toMatchObject({ name: "Berry", variantName: "Berry" });
});

it("the variants list tells two flavors of one label apart", () => {
  const china = { ...MARKED, id: "v3", name: "Acme Bar - China - Mint" };
  current = { ...FAMILY, variantName: "Original", variants: [china, MARKED, SHORT] };
  mount();
  for (const name of ["Acme Bar - China - Mint", "Acme Bar 15K - Mint", "Lime"])
    expect(screen.getByRole("link", { name })).toBeInTheDocument();
});

describe("W-3607: take it out of its family", () => {
  const api = jest.requireMock("@/lib/api-client").apiClient as Record<string, jest.Mock>;
  const family = (parentProductId: string | null) =>
    api.get.mockImplementation((url: string) =>
      Promise.resolve({
        data: /^\/products\/v\d$/.test(url) ? { ...SHORT, parentProductId } : [],
      }),
    );
  const takeOut = () =>
    act(
      async () => void fireEvent.click(screen.getByRole("button", { name: "Take out of family" })),
    );
  beforeEach(() => api.patch.mockReset());
  afterEach(() => api.get.mockReset().mockResolvedValue({ data: [] }));

  it("one write and no question; the note says a changed name and its Undo puts it back", async () => {
    const confirm = jest.spyOn(window, "confirm");
    api.patch.mockResolvedValue({ data: { name: "Lime", keptShortName: true } });
    family("p1");
    current = SHORT;
    mount();
    expect(screen.getByText(/^In the family/)).toHaveTextContent("In the family Acme Bar 20K");
    await takeOut();
    expect(confirm).not.toHaveBeenCalled();
    expect(api.patch.mock.calls).toEqual([["/products/v2", { parentProductId: null }]]);
    const note = toast.mock.calls[0][0];
    expect(note).toMatchObject({
      title: "Acme Bar 20K - Lime was taken out of the family Acme Bar 20K",
      description: 'This product is now called "Lime".',
      action: { label: "Undo" },
    });
    family(null);
    cleanup(); // the page is left before Undo
    await act(async () => note.action.onClick());
    expect(api.patch.mock.calls[1]).toEqual(["/products/v2", { parentProductId: "p1" }]);
  });

  /** The page of `product` with its edit form open, while the product becomes `next` behind it. */
  const editWhile = (product: Record<string, unknown>, next: Record<string, unknown>) => {
    current = product;
    const { rerender } = mount();
    fireEvent.click(screen.getAllByTitle("Edit product")[0]);
    current = next;
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ProductDetailPage />
      </QueryClientProvider>,
    );
  };
  const OUT = { ...MARKED, parentProductId: null, parent: null };

  it("Undo beside an open edit: its Save leaves the product in the family", () => {
    editWhile(OUT, MARKED);
    expect(field("Variant of")).toHaveValue("p1");
    expect(saved().parentProductId).toBeUndefined();
  });

  it("the other way round: a product taken out meanwhile stays out", () => {
    editWhile(MARKED, OUT);
    expect(field("Variant of")).toHaveValue("");
    expect(saved().parentProductId).toBeUndefined();
  });

  it("'Variant of' chosen in the form is sent: None, and another family", () => {
    edit(MARKED);
    type("Variant of", "");
    expect(saved().parentProductId).toBeNull();
    cleanup();
    mutate.mockReset();
    edit(ALONE);
    type("Variant of", "p1");
    expect(saved().parentProductId).toBe("p1");
  });

  it("a changed flavor or name goes with the family it was typed for, and nothing else sends it", () => {
    const savedWith = (label: string, value: string) => {
      cleanup();
      mutate.mockReset();
      edit(MARKED);
      type(label, value);
      return saved();
    };
    expect(savedWith("Flavor / variety", "Lime")).toMatchObject({
      name: "Lime",
      variantName: "Lime",
      parentProductId: "p1",
    });
    expect(savedWith("Product name", "Acme Mint Bar 15K")).toMatchObject({
      name: "Acme Mint Bar 15K",
      parentProductId: "p1",
    });
    const emptied = savedWith("Flavor / variety", " ");
    expect([emptied.name, emptied.variantName, emptied.parentProductId]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const other = savedWith("Description", "Sold by the box");
    expect(other.description).toBe("Sold by the box");
    expect([other.name, other.parentProductId]).toEqual([undefined, undefined]);
  });

  it("not beside an open edit, whose Save would put it back: 'Variant of' is there", () => {
    edit(SHORT);
    expect(screen.queryByRole("button", { name: "Take out of family" })).toBeNull();
    expect(field("Variant of")).toHaveValue("p1");
  });
});

// K14 FE1: the page waits for the units v2 flag; these tests are flag-off, so it is known.
jest.mock("@/lib/api/units-v2", () => ({
  ...jest.requireActual("@/lib/api/units-v2"),
  usePricesV2Pending: () => false,
}));
