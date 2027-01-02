import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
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
const onDone = jest.fn();
const answer = (over = {}) => ({
  data: { changed: 2, unchanged: 0, regulated: [], gone: 0, ...over },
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

async function open(ids = ["a", "b"]) {
  const user = userEvent.setup();
  renderWithProviders(<SetCategoryButton selected={new Set(ids)} rows={rows} onDone={onDone} />);
  await user.click(screen.getByRole("button", { name: "Set category…" }));
  return user;
}
const field = () => screen.getByLabelText("Category");
const save = () => screen.getByRole("button", { name: "Set category" });

describe("SetCategoryButton", () => {
  it("sends the ticked ids with one press id; Enter saves, and Undo names the press", async () => {
    mockPost.mockResolvedValue(answer());
    const user = await open();
    expect(save()).toBeDisabled();
    await user.type(field(), " New one {Enter}");
    expect(await screen.findByText("Category set on 2 products.")).toBeInTheDocument();
    const [url, body] = mockPost.mock.calls[0];
    expect([url, body]).toEqual([
      "/products/bulk-category",
      { pressId: expect.any(String), ids: ["a", "b"], category: "New one" },
    ]);
    expect(onDone).toHaveBeenCalledTimes(1);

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
    await user.click(save());
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(3));
    const [one, two, three] = mockPost.mock.calls.map((c) => c[1].pressId);
    expect(two).toBe(one);
    expect(three).not.toBe(one);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("names the first five that kept theirs, and counts the gone", async () => {
    const regulated = Array.from({ length: 17 }, (_, i) => `Widget ${i + 1}`);
    mockPost.mockResolvedValue(answer({ changed: 188, unchanged: 3, regulated, gone: 2 }));
    const user = await open();
    await user.type(field(), "New{Enter}");
    expect(await screen.findByText("Category set on 188 products.")).toBeInTheDocument();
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
  const LABEL = /The label “Snacks” is added too, and stays after Undo\./;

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
    expect(
      await screen.findByText("The label “snacks” is added too, and stays after Undo."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("2 selling rules use this label and will cover these products."),
    ).toBeInTheDocument();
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
