import userEvent from "@testing-library/user-event";
import * as React from "react";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { setCategoryCopy, undoCategoryCopy } from "@/lib/bulk-category";
import { SetCategoryButton } from "./SetCategoryButton";

/** W-4027: one category for the ticked products, with one Undo. */
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const rows = new Map([
  ["a", { category: "Mint" }],
  ["b", { category: null }],
]);
const deal = (category: string, over = {}) => ({
  scope: "CATEGORY",
  category,
  isActive: true,
  startsAt: "2020-01-01",
  endsAt: "2099-01-01",
  ...over,
});
const label = (name: string, activeRestrictionCount = 0) => ({
  id: name,
  name,
  activeRestrictionCount,
  archivedAt: null,
});
let deals: () => unknown;
let labels: unknown[];
const appToast = jest.fn();
let tick: (ids: string[]) => void;
const answer = (over = {}) => ({
  data: {
    category: "New",
    isNew: false,
    changed: 2,
    unchanged: 0,
    regulated: [],
    gone: 0,
    ...over,
  },
});
const lost = { isAxiosError: true, code: "ERR_NETWORK", message: "Network Error" };

beforeEach(() => {
  jest.clearAllMocks();
  deals = () => [];
  labels = [];
  mockGet.mockImplementation(async (url: string) => {
    if (url === "/promotions") return { data: deals() };
    if (url === "/product-categories") return { data: labels };
    return { data: ["Mint", "Snacks"] };
  });
});

/** The products page's part: the ticks, and the bar that is there only while something is ticked. */
function Bar({ ids }: { ids: string[] }) {
  const [selected, setSelected] = React.useState(new Set(ids));
  tick = (next) => setSelected(new Set(next));
  return (
    <>
      <p>{`ticked: [${[...selected].join()}]`}</p>
      {selected.size > 0 && (
        <SetCategoryButton selected={selected} rows={rows} setSelected={setSelected} />
      )}
    </>
  );
}
async function open(ids = ["a", "b"]) {
  const user = userEvent.setup();
  // the app's own handler for a failed save, as in app/providers.tsx
  const mutationCache = new MutationCache({
    onError: (e, _v, _c, m) => handleMutationError(e, m, appToast, { push: jest.fn() } as never),
  });
  const defaultOptions = { queries: { retry: false, gcTime: 0 } };
  renderWithProviders(<Bar ids={ids} />, {
    queryClient: new QueryClient({ mutationCache, defaultOptions }),
  });
  await user.click(screen.getByRole("button", { name: "Set category…" }));
  return user;
}
const reopen = () => fireEvent.click(screen.getByRole("button", { name: "Set category…" }));
const ticked = (ids: string) => expect(screen.getByText(`ticked: [${ids}]`)).toBeInTheDocument();
/** An answer that comes when the test says so. */
function later() {
  let settle!: { resolve: (v: unknown) => void; reject: (e: unknown) => void };
  mockPost.mockReturnValue(new Promise((resolve, reject) => (settle = { resolve, reject })));
  return settle;
}
const field = () => screen.getByLabelText("Category");
const save = () => screen.getByRole("button", { name: "Set category" });

describe("SetCategoryButton", () => {
  it("sends the ticked ids with one press id; Enter saves, and Undo names the press", async () => {
    mockPost.mockResolvedValue(answer());
    const user = await open();
    expect(save()).toBeDisabled();
    await user.type(field(), " New one {Enter}");
    expect(await screen.findByText("Category “New” set on 2 products.")).toBeInTheDocument();
    const [url, body] = mockPost.mock.calls[0];
    expect([url, body]).toEqual([
      "/products/bulk-category",
      { pressId: expect.any(String), ids: ["a", "b"], category: "New one" },
    ]);
    ticked("");

    mockPost.mockResolvedValue({ data: { changed: 1, kept: ["Widget B"] } });
    fireEvent.click(screen.getByRole("button", { name: "Undo" })); // jsdom has no pointer capture for the toast
    expect(mockPost).toHaveBeenLastCalledWith("/products/bulk-category/undo", {
      pressId: body.pressId,
    });
    expect(await screen.findByText("1 product put back.")).toBeInTheDocument();
    expect(screen.getByText("Changed since, so left as it is: Widget B.")).toBeInTheDocument();
  });

  it("a lost answer keeps the window; the same press goes out again, a changed one is a new press", async () => {
    mockPost.mockRejectedValue(lost);
    const user = await open();
    await user.type(field(), "New");
    await user.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't confirm/i);
    await user.click(save());
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(save()).toBeEnabled());
    await user.type(field(), "er");
    expect(screen.queryByRole("alert")).toBeNull(); // it was about the other name
    await user.click(save());
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(3));
    const [one, two, three] = mockPost.mock.calls.map((c) => c[1].pressId);
    expect(two).toBe(one);
    expect(three).not.toBe(one);
    ticked("a,b");
    expect(appToast).not.toHaveBeenCalled(); // the open window says it
  });

  it("a save that fails after its window is closed, or its button is gone, says so in the app's message", async () => {
    let answer = later();
    const user = await open();
    await user.type(field(), "New{Enter}");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => answer.reject(lost));
    await waitFor(() => expect(appToast).toHaveBeenCalledTimes(1));

    answer = later();
    reopen();
    await user.type(field(), "er{Enter}");
    act(() => tick([]));
    await act(async () => answer.reject(lost));
    await waitFor(() => expect(appToast).toHaveBeenCalledTimes(2));
  });

  it("an old failure is not shown for other products, and the same ones keep their press", async () => {
    mockPost.mockRejectedValue(lost);
    const user = await open();
    await user.type(field(), "New{Enter}");
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => tick(["b"]));
    reopen();
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => tick(["a", "b"]));
    reopen();
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn't confirm/i); // still true of these
    await user.click(save());
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
  });

  it("closed while it saves and others ticked: the answer takes off only its own ticks, and no window", async () => {
    const answered = later();
    const user = await open();
    await user.type(field(), "New{Enter}");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => tick(["b", "c"]));
    reopen();
    await act(async () => answered.resolve(answer()));
    expect(await screen.findByText("Category “New” set on 2 products.")).toBeInTheDocument();
    ticked("c");
    expect(screen.getByRole("dialog", { name: "Set category" })).toBeInTheDocument();
    expect(mockPost.mock.calls[0][1].ids).toEqual(["a", "b"]);
  });

  it("an Undo that put nothing back carries no green tick", () => {
    expect(undoCategoryCopy({ changed: 0, kept: ["Widget B"] })).toMatchObject({
      title: "0 products put back.",
      variant: "info",
    });
    expect(undoCategoryCopy({ changed: 1, kept: [] }).variant).toBe("success");
  });

  it("an Undo says which label is still there, and who can take it off when that is why", () => {
    const text = (label: object, kept: string[] = []) =>
      undoCategoryCopy({ changed: 3, kept, label: { name: "Snacks", ...label } as never })
        .description;
    const still = "The label “Snacks” stays on 2 of them.";
    expect(text({ on: 2, admin: false })).toBe(still);
    expect(text({ on: 2, admin: true }, ["Widget B"])).toBe(
      `Changed since, so left as it is: Widget B. ${still} An account admin can take it off.`,
    );
    expect(undoCategoryCopy({ changed: 1, kept: [] }).description).toBeUndefined();
  });

  it("Enter saves the name as it is typed, not the one name that contains it", async () => {
    mockPost.mockResolvedValue(answer());
    const user = await open();
    await user.click(field());
    await screen.findByRole("option", { name: "Mint" });
    await user.type(field(), "in{Enter}");
    await waitFor(() => expect(mockPost.mock.calls[0]?.[1].category).toBe("in"));
  });

  it("sends the name as typed in any capitals, and the message shows the one that was saved", async () => {
    mockPost.mockResolvedValue(answer({ category: "Mint" }));
    const user = await open();
    await user.type(field(), " MINT {Enter}");
    expect(await screen.findByText("Category “Mint” set on 2 products.")).toBeInTheDocument();
    expect(mockPost.mock.calls[0][1].category).toBe("MINT");
  });

  it("says that a category is new, and only when it is and something changed", () => {
    const title = (over: object) => setCategoryCopy(answer(over).data).title;
    expect(title({ isNew: true })).toBe("New category “New” set on 2 products.");
    expect(title({})).toBe("Category “New” set on 2 products.");
    expect(title({ isNew: true, changed: 0 })).toBe("No category changed.");
  });

  it("an Undo that fails can be tried again, for the same press", async () => {
    mockPost.mockResolvedValue(answer());
    const user = await open();
    await user.type(field(), "Mint{Enter}");
    mockPost.mockRejectedValueOnce(lost);
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Couldn't undo")).toBeInTheDocument();
    mockPost.mockResolvedValue({ data: { changed: 2, kept: [] } });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("2 products put back.")).toBeInTheDocument();
    const [pressed, ...undos] = mockPost.mock.calls.map((c) => c[1].pressId);
    expect(undos).toEqual([pressed, pressed]);
  });

  it("reads the deals and the labels as it opens, before a name is typed", async () => {
    await open();
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/promotions"));
    expect(mockGet).toHaveBeenCalledWith("/product-categories", { params: {} });
  });

  it("names the first five that kept theirs, and counts the gone", async () => {
    const regulated = Array.from({ length: 17 }, (_, i) => `Widget ${i + 1}`);
    mockPost.mockResolvedValue(answer({ changed: 188, unchanged: 3, regulated, gone: 2 }));
    const user = await open();
    await user.type(field(), "New{Enter}");
    expect(await screen.findByText("Category “New” set on 188 products.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "3 had it already. 17 kept theirs, because it comes from their regulated type: Widget 1, Widget 2, Widget 3, Widget 4, Widget 5 and 12 more. 2 are no longer in your list.",
      ),
    ).toBeInTheDocument();
  });

  it("all regulated: says so and offers no Undo", async () => {
    mockPost.mockResolvedValue(answer({ changed: 0, regulated: ["Widget R"] }));
    const user = await open(["a"]);
    await user.type(field(), "New{Enter}");
    expect(await screen.findByText("No category changed.")).toBeInTheDocument();
    expect(screen.getByText(/1 kept theirs.*: Widget R\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  const DEALS = "Running category deals follow the category.";
  const LABEL = "The label “Snacks” is added too.";

  it("says nothing about deals, labels or rules that these products don't meet", async () => {
    deals = () => [
      deal("Vape"),
      deal("Mint", { isActive: false }),
      deal("Mint", { endsAt: "2021-01-01" }),
    ];
    labels = [label("Vape", 1)];
    const user = await open();
    await user.type(field(), "Snacks");
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/promotions"));
    expect(screen.queryByText(DEALS)).toBeNull();
    expect(screen.queryByText(/label/)).toBeNull();
  });

  it("says that a deal is left or joined, and that a label and its selling rules come along", async () => {
    deals = () => [deal("Mint")];
    labels = [label("snacks", 2)];
    const user = await open();
    await user.type(field(), "Snacks");
    expect(await screen.findByText(DEALS)).toBeInTheDocument(); // "a" leaves Mint
    expect(await screen.findByText("The label “snacks” is added too.")).toBeInTheDocument();
    expect(
      screen.getByText("2 selling rules use this label and will cover these products."),
    ).toBeInTheDocument();
  });

  it("a deal on the name in other capitals may be joined, also by a product that has the typed one", async () => {
    deals = () => [deal("MINT")];
    const user = await open(["a"]);
    await user.type(field(), "Mint");
    expect(await screen.findByText(DEALS)).toBeInTheDocument();
  });

  it("who may not read the deals is told that they follow", async () => {
    deals = () => {
      throw new Error("403");
    };
    const user = await open();
    await user.type(field(), "snacks");
    expect(await screen.findByText(DEALS)).toBeInTheDocument();
  });

  it("a product that has the deal's own category stays in it: nothing to say", async () => {
    deals = () => [deal("Mint")];
    const user = await open(["a"]);
    await user.type(field(), "Mint");
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/promotions"));
    expect(screen.queryByText(DEALS)).toBeNull();
  });

  const from = (day: number) => ({ startsAt: `2098-01-0${day}T12:00:00` });
  const starts = (name: string, day: number) =>
    `A deal on “${name}” starts Jan ${day}. Products in that category get it.`;
  it.each([
    ["is joined by another spelling", [deal("SNACKS", from(3))], [starts("SNACKS", 3)]],
    ["is left", [deal("Mint", from(3))], [starts("Mint", 3)]],
    ["is paused", [deal("SNACKS", { ...from(3), isActive: false })], []],
    ["is the later of two", [deal("SNACKS", from(4)), deal("Mint", from(3))], [starts("Mint", 3)]],
    [
      "comes with a running one",
      [deal("SNACKS", from(3)), deal("Mint")],
      [DEALS, starts("SNACKS", 3)],
    ],
  ])("a deal that hasn't started %s", async (_, list, lines) => {
    deals = () => list;
    labels = [label("Snacks")];
    const user = await open();
    await user.type(field(), "snacks");
    await screen.findByText(LABEL); // the lists are read
    expect(screen.queryAllByText(/\bdeals?\b/i).map((p) => p.textContent)).toEqual(lines);
  });

  it("a label without rules names no rule, and none is added to a product that has the category", async () => {
    labels = [label("Snacks"), label("Mint")];
    const user = await open(["a"]);
    await user.type(field(), "Snacks");
    expect(await screen.findByText(LABEL)).toBeInTheDocument();
    expect(screen.queryByText(/selling rule/)).toBeNull();
    await user.clear(field());
    await user.type(field(), "mint");
    expect(screen.queryByText(/is added too/)).toBeNull();
  });

  it("over 1,000 products: says the limit and can't be sent", async () => {
    const user = await open(Array.from({ length: 1001 }, (_, i) => `p${i}`));
    await user.type(field(), "Snacks");
    expect(screen.getByText("Select up to 1,000 products at a time.")).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });
});
