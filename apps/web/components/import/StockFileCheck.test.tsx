import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { InventoryImportRow } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import SettingsImportPage from "@/app/(dashboard)/settings/import/page";

/** W-3418 (G4 "The stock file"): the import page as a person uses it, and the exact requests it sends. */
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
/** One array for good: the page's cards keep it in an effect, so a new one per render would never stop rendering. */
const mockNone: never[] = [];
jest.mock("@/lib/api/import-resolution", () => ({
  useIncompleteProducts: () => ({ data: mockNone, isLoading: false }),
  useCompleteSetup: () => ({ mutate: jest.fn() }),
}));
jest.mock("@/lib/api/numbering", () => ({
  ...jest.requireActual("@/lib/api/numbering"),
  useNumberingSettings: () => ({ data: mockNone, isLoading: false }),
  useUpdateNumbering: () => ({ mutate: jest.fn() }),
}));

const post = apiClient.post as jest.Mock;
const SAVED = 1_700_000_000_000;

const row = (over: Partial<InventoryImportRow>) =>
  ({
    row: 2,
    label: "Cherry",
    productName: "Cherry",
    status: "set",
    reason: null,
    fromPieces: 985,
    toPieces: 1000,
    ...over,
  }) as InventoryImportRow;

const cherry = row({
  file: {
    figure: 985,
    says: ["With the time: 985, 15 sold since 8:14 AM on invoices 1040 and 1041."],
  },
});
const grape = row({ row: 3, label: "Grape", productName: "Grape", fromPieces: 40, toPieces: 30 });
const lemon = row({ row: 4, label: "Lemon", status: "unchanged", fromPieces: 7, toPieces: 7 });
const mystery = row({
  row: 5,
  label: "Mystery",
  productName: null,
  status: "skipped",
  reason: "matched no product",
});

const importButton = () =>
  screen.getByRole("button", { name: /^Import (Inventory stock levels|and replace)/ });
/** The stock card's own body: its Import button stands beside its file field. */
const fileField = () =>
  screen
    .getByText(/Update stock quantities from a CSV file/)
    .closest(".rounded-xl")!
    .querySelector('input[type="file"]') as HTMLInputElement;
const calls = () =>
  post.mock.calls.map(([url, form]: [string, FormData]) => ({
    url,
    file: (form.get("file") as File | null)?.name,
    page: form.has("page") ? JSON.parse(form.get("page") as string) : undefined,
  }));

const AT = "2026-12-28T13:14:00.000Z";
async function choose(rows: InventoryImportRow[] | "fails", after: InventoryImportRow[] = []) {
  post.mockImplementation((url: string) =>
    url.includes("dryRun")
      ? rows === "fails"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve({
            data: { dryRun: true, rows, errors: [], saved: { at: AT, clock: "8:14 AM" } },
          })
      : Promise.resolve({ data: { updated: 1, created: 0, skipped: 0, errors: [], rows: after } }),
  );
  renderWithProviders(<SettingsImportPage />);
  await userEvent.upload(
    fileField(),
    new File(["SKU,Closing Stock\n"], "stock.csv", { type: "text/csv", lastModified: SAVED }),
  );
  await waitFor(() => expect(importButton()).toBeEnabled());
}

describe("W-3418: the stock file, before Import", () => {
  beforeEach(() => post.mockReset());

  it("choosing the file runs the check, with both clocks, and shows both figures and the sales", async () => {
    await choose([lemon, grape, cherry, mystery]);
    expect(calls()).toEqual([
      {
        url: "/import/inventory?dryRun=true",
        file: "stock.csv",
        page: { clock: expect.any(Number), saved: SAVED },
      },
    ]);
    const items = within(screen.getByTestId("stock-file-check")).getAllByRole("listitem");
    expect(items.map((i) => i.textContent?.trim())).toEqual([
      "Cherry: file 1,000. With the time: 985, 15 sold since 8:14 AM on invoices 1040 and 1041. Stock will be 1,000.",
      "Grape: 40 → 30",
      "Mystery: matched no product",
    ]);
    expect(screen.getByText("1 row stays as it is.")).toBeInTheDocument();
  });

  it("a check that fails stops nobody: Import sends the file as before", async () => {
    await choose("fails");
    expect(screen.queryByTestId("stock-file-check")).not.toBeInTheDocument();
    await userEvent.click(importButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(calls()[1]).toEqual({ url: "/import/inventory", file: "stock.csv", page: undefined });
  });
});

describe("W-3418: the stock card itself", () => {
  beforeEach(() => post.mockReset());

  it("a corrected file with the same name is checked again: the field is empty after each choice", async () => {
    await choose([cherry]);
    expect(fileField().files).toHaveLength(0); // a browser reports no change for a name the field still holds
    await userEvent.upload(fileField(), new File(["SKU,Closing Stock\nA,970\n"], "stock.csv"));
    await waitFor(() => expect(calls()).toHaveLength(2));
    expect(calls()[1]).toMatchObject({ url: "/import/inventory?dryRun=true", file: "stock.csv" });
  });

  it("the list comes in under Import, so none of its buttons lands where Import was tapped", async () => {
    await choose([cherry]);
    const list = screen.getByTestId("stock-file-check");
    expect(importButton().compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // the drop zone must not give way either: it would pull Import up and the list under the finger
    expect(fileField().parentElement).not.toHaveClass("flex-1");
  });
});

/** Three rows of an export: goods moved, nothing moved, a wrong count in between. */
const same = "The file says 1,000, the same as when it was exported.";
const sold = row({
  file: {
    own: "goods",
    figure: 985,
    says: [`${same} Stock will be 985: 15 sold since 8:14 AM. Are 1,000 on the shelf now?`],
  },
});
const still = row({
  row: 3,
  status: "unchanged",
  fromPieces: 40,
  toPieces: 40,
  file: { own: "goods", figure: 40, says: [] },
});
const wrong = row({
  row: 4,
  label: "Plum",
  productName: "Plum",
  fromPieces: 880,
  file: {
    own: "corrected",
    figure: 1000,
    says: [`${same} Stock was counted or corrected since: it's 880.`],
  },
});

describe("W-3418: the presses, and what Import sends", () => {
  beforeEach(() => post.mockReset());
  const press = (name: RegExp) => userEvent.click(screen.getByRole("button", { name }));
  const sent = async () => {
    const before = post.mock.calls.length;
    await userEvent.click(importButton());
    await waitFor(() => expect(post.mock.calls.length).toBeGreaterThan(before)); // a lost answer is followed by a check
    return calls()[before];
  };

  it("another file, nothing pressed: the plain request; pressed: that row with the time", async () => {
    await choose([cherry, grape]);
    expect((await sent()).page).toBeUndefined();
  });

  it("the time button: pressed sends the rows, a second press takes it back", async () => {
    await choose([cherry, grape]);
    const time = /Use the time this file was saved, 8:14 AM/;
    await press(time);
    expect(screen.getByText("Stock will be 985.")).toBeInTheDocument();
    await press(time);
    expect(screen.getByText("Stock will be 1,000.")).toBeInTheDocument();
    await press(time);
    expect((await sent()).page).toEqual({ saved: AT, leave: [], time: [2] });
  });

  it("an export: rows stay by themselves, a corrected row is set as in the file, and again", async () => {
    await choose([sold, still, wrong]);
    expect((await sent()).page).toEqual({ saved: AT, leave: [2, 3], time: [] });
    // pressed again after the result is shown: the same choices, never a plain import that sets the 15 back
    await screen.findAllByText(/1 updated/);
    expect((await sent()).page).toEqual({ saved: AT, leave: [2, 3], time: [] });
  });

  it("Keep 1,000 and Leave it at 880, each for its own row; a second press takes Keep back", async () => {
    await choose([sold, still, wrong]);
    await press(/Keep 1,000/);
    await press(/Leave it at 880/);
    expect(screen.getByText("Stock will be 1,000.")).toBeInTheDocument();
    expect(screen.getByText("Stock will be 880.")).toBeInTheDocument();
    await press(/Keep 1,000/);
    expect(screen.getByText(/Are 1,000 on the shelf now\?/)).toBeInTheDocument();
    await press(/Keep 1,000/);
    expect((await sent()).page).toEqual({ saved: AT, leave: [3, 4], time: [] });
  });

  it("the result says how many products kept their newer stock", async () => {
    const kept = [
      row({ status: "unchanged" }), // 985 stays, the file says 1,000
      row({ row: 3, status: "unchanged", fromPieces: 880 }),
      row({ row: 4, status: "unchanged", fromPieces: 40, toPieces: 40 }),
    ];
    await choose([sold, wrong, still], kept);
    await sent();
    expect(await screen.findAllByText(/2 products kept their newer stock/)).not.toHaveLength(0);
  });

  it("a plain import's result says nothing about kept stock", async () => {
    await choose([cherry], [cherry, lemon]);
    await sent();
    await screen.findAllByText(/1 updated/);
    expect(screen.queryByText(/newer stock/)).not.toBeInTheDocument();
  });

  /** A product counted after the file's time, in any file. */
  const counted = (over: Partial<InventoryImportRow> = {}) =>
    row({
      row: 6,
      productName: "Fig",
      fromPieces: 880,
      file: {
        own: "counted",
        figure: 880,
        says: ["Counted at 9:00 AM: 880. The file is from 8:14 AM."],
      },
      ...over,
    });
  const same = counted({ row: 7, fromPieces: 1000, status: "unchanged" });

  it("a counted product: first in the list, on the button, and its own button takes it back", async () => {
    await choose([cherry, grape, counted(), same]);
    const [first] = within(screen.getByTestId("stock-file-check")).getAllByRole("listitem");
    expect(first).toHaveTextContent(
      "Fig: file 1,000. Counted at 9:00 AM: 880. The file is from 8:14 AM. Stock will be 1,000. Leave it at 880",
    );
    expect(importButton()).toHaveTextContent(/^Import and replace 1 newer count$/);
    await press(/Leave it at 880/);
    expect(first).toHaveTextContent("Stock will be 880.");
    expect(importButton()).toHaveTextContent(/^Import Inventory stock levels$/);
    expect((await sent()).page).toEqual({ saved: AT, leave: [6], time: [] });
  });

  it("three counts on the button; the time leaves them all and is said on the row", async () => {
    await choose([cherry, counted(), counted({ row: 8 }), counted({ row: 9 })]);
    expect(importButton()).toHaveTextContent(/^Import and replace 3 newer counts$/);
    await press(/Use the time/);
    expect(importButton()).toHaveTextContent(/^Import Inventory stock levels$/);
    expect(screen.getAllByText("Stock will be 880.")).toHaveLength(3);
    await press(/Use the time/);
    expect(importButton()).toHaveTextContent(/^Import and replace 3 newer counts$/);
    await press(/Use the time/);
    expect((await sent()).page).toEqual({ saved: AT, leave: [6, 8, 9], time: [2] });
  });

  it("nothing pressed: a counted product is imported plainly, as always", async () => {
    await choose([counted()]);
    expect((await sent()).page).toBeUndefined();
  });

  it("a line above Import points to the list, until the result is there", async () => {
    await choose([cherry]);
    const line = screen.getByText(/Look at the list below/);
    expect(line.compareDocumentPosition(importButton())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await sent();
    await waitFor(() =>
      expect(screen.queryByText(/Look at the list below/)).not.toBeInTheDocument(),
    );
  });

  /** Import's answer never comes; the check after it finds these rows, or fails as well. */
  const loseAnswer = (rows?: InventoryImportRow[]) =>
    post.mockImplementation((url: string) =>
      rows && url.includes("dryRun")
        ? Promise.resolve({ data: { rows, errors: [], saved: { at: AT, clock: "8:14 AM" } } })
        : Promise.reject(new Error("offline")),
    );
  const checkedAgain = async () => {
    await waitFor(() =>
      expect(calls().map((c) => c.url)).toEqual([
        "/import/inventory?dryRun=true",
        "/import/inventory",
        "/import/inventory?dryRun=true",
      ]),
    );
    await waitFor(() => expect(importButton()).toBeEnabled());
  };

  it("the answer is lost after the server wrote: checked again, the row says what stock is now", async () => {
    const says = [
      "Counted at 9:00 AM: 880, now 1,000. The file is from 8:14 AM.",
      "A stock file or a correction changed it after the count. If 1,000 isn't on the shelf, count it again.",
    ];
    const wrote = { own: "counted" as const, figure: 1000, says };
    await choose([cherry, counted()]);
    loseAnswer([cherry, counted({ fromPieces: 1000, status: "unchanged", file: wrote })]);
    await sent();
    expect(await screen.findByText(/880, now 1,000\./)).toBeInTheDocument();
    await checkedAgain();
    await press(/Use the time/);
    expect(screen.queryByText("Stock will be 880.")).not.toBeInTheDocument();
    expect(importButton()).toHaveTextContent(/^Import Inventory stock levels$/);
  });

  it.each([
    ["works", [cherry, counted()]],
    ["fails as well", undefined],
  ])(
    "the answer is lost and the check after it %s: the choices stay, the same is sent again",
    async (_how, found) => {
      await choose([cherry, counted()]);
      await press(/Use the time/);
      loseAnswer(found);
      const first = await sent();
      expect(first.page).toEqual({ saved: AT, leave: [6], time: [2] });
      await checkedAgain();
      expect(screen.getByText("Stock will be 985.")).toBeInTheDocument();
      expect((await sent()).page).toEqual(first.page);
    },
  );

  it("the answer to a second Import is lost: the list is the new check, not the first result", async () => {
    await choose([cherry], [row({ fromPieces: 985, status: "unchanged", file: cherry.file })]);
    await press(/Use the time/);
    await sent();
    expect(await screen.findByText("Stock is 985.")).toBeInTheDocument();
    loseAnswer([cherry]);
    await sent();
    expect(await screen.findByText("Stock will be 985.")).toBeInTheDocument();
  });

  it("a row whose write failed says so, and no figure", async () => {
    const failed = row({
      status: "skipped",
      reason: "import failed",
      file: { figure: 985, says: [] },
    });
    await choose([cherry], [failed]);
    await press(/Use the time/);
    await sent();
    expect(await screen.findByText(/import failed/)).toBeInTheDocument();
    expect(screen.queryByText(/Stock is/)).not.toBeInTheDocument();
  });

  it("the result says which count stayed, and at what", async () => {
    await choose([cherry], [counted({ status: "unchanged" })]);
    await press(/Use the time/);
    await sent();
    expect(await screen.findByText("Stock is 880.")).toBeInTheDocument();
    expect(importButton()).toHaveTextContent(/^Import Inventory stock levels$/);
    expect(screen.queryByRole("button", { name: /Use the time/ })).not.toBeInTheDocument();
  });
});
