import * as React from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import type { FamilyJoinDto } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { FamilyJoinNote } from "@/components/import/FamilyJoinNote";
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
    expect(screen.getByText("Added to Acme Bar 15K 5CT")).toBeInTheDocument();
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
    expect(screen.getByText("Added to Acme Bar Three")).toBeInTheDocument();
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

  it("one note for 37, Undo in parts, and the products stay", async () => {
    renderWithProviders(<FamilyJoinNote result={many} />);
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent(
      "37 products joined their families. 1 product is on its own: choose a family.",
    );
    expect(screen.getByText(/Its box size isn't the usual one in/)).toBeInTheDocument();
    post
      .mockResolvedValueOnce({ data: { done: [], kept: [], next: "p20" } })
      .mockResolvedValueOnce({ data: { done: [], kept: [], next: null } });
    await press("Undo");
    expect(bodies("/products/family-links/undo")).toEqual([
      { linkId: LINK },
      { linkId: LINK, after: "p20" },
    ]);
    expect(note).toHaveTextContent("Undone. The products stay.");
    expect(note).toHaveFocus();
  });

  it("a refused choice keeps its button; a lost Undo keeps Undo", async () => {
    renderWithProviders(<FamilyJoinNote result={many} />);
    post.mockResolvedValueOnce({ data: { succeeded: [], failed: [{ id: "n", reason: "Taken" }] } });
    await press("Add to Acme Bar 15K 5CT");
    expect(screen.getByText("Taken")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to Acme Bar 15K 5CT" })).toBeInTheDocument();
    post.mockRejectedValueOnce(new Error("offline"));
    await press("Undo");
    expect(screen.getByText("Couldn't undo that")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });
});
