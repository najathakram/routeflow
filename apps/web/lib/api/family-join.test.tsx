import * as React from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import type { FamilyJoinDto } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { FamilyJoinNote } from "@/components/import/FamilyJoinNote";
import { ImportCsvPanel } from "@/components/import/ImportCsvPanel";
import { useCreateProduct } from "./products";

/** W-3743 (N6): the note after a new product or an import, with Undo and a button for each family that fits. */
const post = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
}));

const BAR = { id: "bar", name: "Acme Bar 15K 5CT" };
const TWIN = { id: "twin", name: "Acme Bar Two" };
const THIRD = { id: "third", name: "Acme Bar Three" };
const grape = { id: "n", name: "Acme Bar 15K 5CT - Grape" };
const LINK = "link-1";
const joinedOne: FamilyJoinDto = {
  linkId: LINK,
  joined: [{ ...grape, family: BAR }],
  unsure: [],
};
const unsure = (over: Partial<FamilyJoinDto["unsure"][number]> = {}): FamilyJoinDto => ({
  linkId: LINK,
  joined: [],
  unsure: [{ ...grape, flavor: "Grape", why: "families", families: [BAR, TWIN, THIRD], ...over }],
});
const press = (name: string | RegExp) =>
  act(async () => void fireEvent.click(screen.getByRole("button", { name })));
const bodies = (url: string) => post.mock.calls.filter(([u]) => u === url).map(([, b]) => b);

beforeEach(() => post.mockReset());

describe("after one new product", () => {
  const Create = () => {
    const create = useCreateProduct();
    return <button onClick={() => create.mutate({ name: grape.name })}>Save</button>;
  };
  const save = async (familyJoin?: FamilyJoinDto) => {
    post.mockResolvedValueOnce({ data: { ...grape, familyJoin } });
    renderWithProviders(<Create />);
    await press("Save");
  };

  it("says which family it joined, and Undo takes back that link", async () => {
    await save(joinedOne);
    expect(screen.getByText("Added to the family Acme Bar 15K 5CT")).toBeInTheDocument();
    post.mockResolvedValueOnce({ data: { done: ["n"], kept: [], next: null } });
    await press("Undo");
    expect(bodies("/products/family-links/undo")).toEqual([{ linkId: LINK }]);
    expect(screen.getByText("Taken out of the family")).toBeInTheDocument();
  });

  it("two or more fit: a button for each, and the pressed one gets it", async () => {
    await save(unsure());
    expect(screen.getByText("More than one family fits.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Add to/ })).toHaveLength(3);
    post.mockResolvedValueOnce({ data: { succeeded: ["n"], failed: [] } });
    await press("Add to Acme Bar Three");
    expect(bodies("/products/bulk-assign-parent")).toEqual([
      {
        parentProductId: "third",
        linkId: expect.any(String),
        assignments: [{ id: "n", variantName: "Grape", seenParentId: null }],
      },
    ]);
    expect(screen.getByText("Added to the family Acme Bar Three")).toBeInTheDocument();
  });

  it("no box size yet: says so, and one press adds it", async () => {
    await save(unsure({ why: "box", families: [BAR] }));
    expect(screen.getByText("It has no box size yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to Acme Bar 15K 5CT" })).toBeInTheDocument();
  });

  it("the family has that name already: says so, and offers no button that can't work", async () => {
    await save(unsure({ why: "taken", families: [BAR] }));
    const text = "Acme Bar 15K 5CT already has a product with this name.";
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Add to/ })).toBeNull();
  });

  it("a failed Undo, and a failed choice, keep a way to try again", async () => {
    await save(joinedOne);
    post.mockRejectedValueOnce(new Error("offline"));
    await press("Undo");
    expect(screen.getByText("Couldn't undo that")).toBeInTheDocument();
    post.mockResolvedValueOnce({ data: { done: ["n"], kept: [], next: null } });
    await press("Try again");
    expect(bodies("/products/family-links/undo")).toEqual([{ linkId: LINK }, { linkId: LINK }]);
    expect(screen.getByText("Taken out of the family")).toBeInTheDocument();

    post.mockResolvedValueOnce({ data: { ...grape, familyJoin: unsure() } });
    await press("Save");
    post.mockRejectedValueOnce(new Error("offline"));
    await press("Add to Acme Bar Two");
    post.mockResolvedValueOnce({ data: { succeeded: ["n"], failed: [] } });
    await press("Try again");
    const sent = bodies("/products/bulk-assign-parent");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]); // the same press again, not a second one
    expect(screen.getByText("Added to the family Acme Bar Two")).toBeInTheDocument();
  });

  it("an answer without a result says nothing", async () => {
    await save();
    expect(screen.queryByText(/family|on its own/)).toBeNull();
  });
});

describe("after an import", () => {
  const many: FamilyJoinDto = {
    ...unsure({ why: "pack", families: [BAR] }),
    joined: Array.from({ length: 37 }, (_, i) => ({ id: `p${i}`, name: `Acme ${i}`, family: BAR })),
  };

  const ids = many.joined.map((p) => p.id);

  it("one note for 37, Undo in parts, and the products stay", async () => {
    renderWithProviders(<FamilyJoinNote result={many} />);
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent(
      "37 products joined their families. 1 product is on its own: choose a family.",
    );
    expect(screen.getByText(/Its box size isn't the usual one in/)).toBeInTheDocument();
    post
      .mockResolvedValueOnce({ data: { done: ids.slice(0, 20), kept: [], next: "p20" } })
      .mockResolvedValueOnce({ data: { done: ids.slice(20), kept: [], next: null } });
    await press("Undo");
    expect(bodies("/products/family-links/undo")).toEqual([
      { linkId: LINK },
      { linkId: LINK, after: "p20" },
    ]);
    expect(note).toHaveTextContent(
      "Undone for 37 products. 1 more product needs a family: choose one below.",
    );
    expect(note).toHaveFocus();
  });

  it("the Undo button shows how far it is, and takes no second press", async () => {
    renderWithProviders(<FamilyJoinNote result={many} />);
    let end!: (answer: unknown) => void;
    post
      .mockResolvedValueOnce({ data: { done: ids.slice(0, 20), kept: [], next: "p20" } })
      .mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
    await press("Undo");
    await press("20 of 37 taken back");
    expect(bodies("/products/family-links/undo")).toHaveLength(2);
    await act(async () => end({ data: { done: ids.slice(20), kept: [], next: null } }));
    expect(screen.queryByRole("button", { name: /taken back|^Undo$/ })).toBeNull();
  });

  it("a name the family has already: said, no button, and nothing to choose", () => {
    renderWithProviders(<FamilyJoinNote result={unsure({ why: "taken", families: [BAR] })} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      /^1 product has a name that its family already has\.$/,
    );
    expect(screen.getByText(/Acme Bar 15K 5CT already has a product/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Add to/ })).toBeNull();
  });

  it("a refused choice keeps its button; a lost Undo keeps Undo", async () => {
    renderWithProviders(<FamilyJoinNote result={many} />);
    post.mockResolvedValueOnce({ data: { succeeded: [], failed: [{ id: "n", reason: "Taken" }] } });
    await press("Add to Acme Bar 15K 5CT");
    expect(screen.getByText("Taken")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to Acme Bar 15K 5CT" })).toBeInTheDocument();
    post.mockRejectedValueOnce(new Error("offline"));
    await press("Undo");
    expect(screen.getByText("Couldn't undo everything")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("the choices are open while one waits, and Undo is a finger high", () => {
    const { container } = renderWithProviders(<FamilyJoinNote result={many} />);
    expect(container.querySelector("details")).toHaveAttribute("open");
    expect(screen.getByRole("button", { name: "Undo" })).toHaveClass("min-h-11");
  });

  it("Undo in the toast of a choice brings its button back", async () => {
    renderWithProviders(<FamilyJoinNote result={unsure({ families: [BAR] })} />);
    post.mockResolvedValueOnce({ data: { succeeded: ["n"], failed: [] } });
    await press("Add to Acme Bar 15K 5CT");
    expect(screen.queryByRole("button", { name: "Add to Acme Bar 15K 5CT" })).toBeNull();
    post.mockResolvedValueOnce({ data: { done: ["n"], kept: [], next: null } });
    await press("Undo");
    expect(screen.getByRole("button", { name: "Add to Acme Bar 15K 5CT" })).toBeInTheDocument();
  });

  it("an Undo that some products stay out of names them and says why", async () => {
    const { container } = renderWithProviders(<FamilyJoinNote result={{ ...many, unsure: [] }} />);
    expect(container.querySelector("details")).not.toHaveAttribute("open");
    const kept = [{ id: "p3", name: "Acme 3", reason: "It was changed after." }];
    post.mockResolvedValueOnce({ data: { done: ids.slice(1), kept, next: null } });
    await press("Undo");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Undone for 36 products. 1 product stayed in its family.",
    );
    expect(screen.getByText("Acme 3: It was changed after.")).toBeInTheDocument();
    expect(container.querySelector("details")).toHaveAttribute("open");
  });

  it("the Undo of one product says so", async () => {
    renderWithProviders(<FamilyJoinNote result={joinedOne} />);
    post.mockResolvedValueOnce({ data: { done: ["n"], kept: [], next: null } });
    await press("Undo");
    expect(screen.getByRole("status")).toHaveTextContent(/^Undone for 1 product\.$/);
  });

  it("an Undo that stops halfway keeps Undo and says how many are back", async () => {
    renderWithProviders(<FamilyJoinNote result={many} />);
    post
      .mockResolvedValueOnce({ data: { done: ids.slice(0, 20), kept: [], next: "p20" } })
      .mockRejectedValueOnce(new Error("offline"));
    await press("Undo");
    expect(screen.getByText(/^Undone for 20 products\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("the import panel shows the note, and its message names the families", async () => {
    const plan = { created: 38, updated: 0, unchanged: 0, skipped: 0, errors: [], rows: [] };
    const rest = { skippedRows: [], warnings: [], unknownColumns: [] };
    post
      .mockResolvedValueOnce({ data: { ...plan, ...rest, dryRun: true } })
      .mockResolvedValueOnce({ data: { ...plan, ...rest, dryRun: false, familyJoin: many } });
    renderWithProviders(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={[{ field: "name", canonical: "Item Name", aliases: ["Item Name"] }]}
        testIdPrefix="products"
      />,
    );
    fireEvent.change(screen.getByTestId("products-file-input"), {
      target: { files: [new File(["Item Name\nAcme"], "p.csv", { type: "text/csv" })] },
    });
    await act(async () => void fireEvent.click(screen.getByTestId("products-preview-button")));
    await act(async () => void fireEvent.click(screen.getByTestId("products-import-button")));
    expect(screen.getByText(/^37 products joined their families\. 1 product/)).toBeInTheDocument();
    expect(
      screen.getByText("38 created, 0 updated. 37 products joined a family: Acme Bar 15K 5CT"),
    ).toBeInTheDocument();
  });
});
