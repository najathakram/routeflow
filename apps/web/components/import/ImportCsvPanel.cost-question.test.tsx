import * as React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { ImportCostRow } from "@routeflow/types";
import { ImportCsvPanel } from "./ImportCsvPanel";

// W-3297: the products whose Cost is too high for one piece, each with Box / Piece. A tap previews again with the rows
// read as a box cost, and Import sends the same rows. Without a tap, Import sends what it always sent.

const post = jest.fn();
jest.mock("@/lib/export", () => ({ downloadCsv: jest.fn() }));
jest.mock("@/lib/api-client", () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));

const result = (costRows?: ImportCostRow[], dryRun = true) => ({
  data: {
    created: 0,
    updated: 1,
    errors: [],
    rows: [],
    skippedRows: [],
    warnings: [],
    unknownColumns: [],
    dryRun,
    ...(costRows ? { costRows } : {}),
  },
});
const grape: ImportCostRow = { row: 2, name: "acme-grape", per: "piece", piece: 47, box: 564 };
const grapeBox: ImportCostRow = { ...grape, per: "box", piece: 3.9167, box: 47 };
const cheap: ImportCostRow = { row: 3, name: "acme-cheap", per: "piece", piece: 3.5, box: 42 };
const ADVICE =
  "If the costs in this file are for a box, put them in a column named Cost per box, leave the column they are in now empty, and import the file again. Or choose Box for one product.";
const list = () => screen.queryByRole("list", { name: ADVICE });
const line = (name: string) => within(list()!).getByText(name).closest("li")!;
const button = (name: string) => screen.getByRole("button", { name });

const pick = () =>
  fireEvent.change(screen.getByTestId("p-file-input"), {
    target: { files: [new File(["Name,Cost\nacme-cola,47"], "p.csv", { type: "text/csv" })] },
  });
async function preview(costRows?: ImportCostRow[]) {
  post.mockResolvedValueOnce(result(costRows));
  render(
    <ImportCsvPanel
      template={{ headers: ["Item Name"], fileName: "t.csv" }}
      endpoint="/import/products"
      title="Products"
      columns={[]}
      testIdPrefix="p"
    />,
  );
  pick();
  fireEvent.click(screen.getByTestId("p-preview-button"));
  await screen.findByTestId("p-summary");
}
const tap = async (name: string, next: ImportCostRow[]) => {
  post.mockResolvedValueOnce(result(next));
  fireEvent.click(button(name));
  await waitFor(() => expect(button(name)).toHaveAttribute("aria-pressed", "true"));
  await waitFor(() => expect(screen.getByTestId("p-import-button")).toBeEnabled());
};
const sentRows = () => post.mock.calls.map(([, body]) => (body as FormData).get("costRows"));
const PREVIEW = "/import/products?dryRun=true";
const IMPORT = "/import/products?dryRun=false";
const urls = () => post.mock.calls.map(([u]) => u);

beforeEach(() => jest.clearAllMocks());

describe("ImportCsvPanel: products whose cost is too high for one piece", () => {
  it("one line for the whole file, and what is saved per product, from the server's figures", async () => {
    await preview([grapeBox, cheap]);
    expect(screen.getByText(ADVICE)).toBeVisible();
    expect(line("acme-grape")).toHaveTextContent("$47.00 a box = $3.92 a piece");
    expect(line("acme-cheap")).toHaveTextContent("$3.50 a piece = $42.00 a box");
    expect(button("Box: acme-grape")).toHaveAttribute("aria-pressed", "true");
    expect(button("Piece: acme-grape")).toHaveAttribute("aria-pressed", "false");
    expect(button("Piece: acme-cheap")).toHaveAttribute("aria-pressed", "true");
  });

  it("no tap: Import is enabled and sends no choice", async () => {
    await preview([grape, cheap]);
    post.mockResolvedValueOnce(result([grape, cheap], false));
    fireEvent.click(screen.getByTestId("p-import-button"));
    await waitFor(() => expect(list()).toBeNull());
    expect(urls()).toEqual([PREVIEW, IMPORT]);
    expect(sentRows()).toEqual([null, null]);
  });

  it("a tap changes only that product, a second keeps the first, and Import sends the same", async () => {
    const cheapBox: ImportCostRow = { ...cheap, per: "box", piece: 0.2917, box: 3.5 };
    await preview([grape, cheap]);
    await tap("Box: acme-grape", [grapeBox, cheap]);
    await tap("Box: acme-cheap", [grapeBox, cheapBox]);
    await tap("Piece: acme-cheap", [grapeBox, cheap]);
    post.mockResolvedValueOnce(result(undefined, false));
    fireEvent.click(screen.getByTestId("p-import-button"));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(5));
    expect(urls()).toEqual([PREVIEW, PREVIEW, PREVIEW, PREVIEW, IMPORT]);
    expect(sentRows()).toEqual([null, "2", "2,3", "2", "2"]);
  });

  it("a failed second preview keeps the choices the figures on the page were made with", async () => {
    await preview([grape]);
    post.mockRejectedValueOnce(new Error("network"));
    fireEvent.click(button("Box: acme-grape"));
    await waitFor(() => expect(screen.getByTestId("p-import-button")).toBeEnabled());
    expect(button("Box: acme-grape")).toHaveAttribute("aria-pressed", "false");
  });

  it("another file starts without a choice", async () => {
    await preview([grapeBox]);
    pick();
    expect(list()).toBeNull();
    post.mockResolvedValueOnce(result([grape]));
    fireEvent.click(screen.getByTestId("p-preview-button"));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(sentRows()[1]).toBeNull();
  });

  it("a preview that lands after another file was picked is dropped, choices and all", async () => {
    await preview([grape]);
    let land!: (r: unknown) => void;
    post.mockReturnValueOnce(new Promise((r) => (land = r)));
    fireEvent.click(button("Box: acme-grape"));
    pick();
    land(result([grapeBox]));
    await waitFor(() => expect(screen.getByTestId("p-preview-button")).toBeEnabled());
    expect(list()).toBeNull();
    expect(screen.getByTestId("p-import-button")).toBeDisabled();
  });

  it("the new figure of a tapped product is read out", async () => {
    await preview([grape]);
    const live = within(line("acme-grape")).getByText(/a piece/);
    expect(live).toHaveAttribute("aria-live", "polite"); // before the figure changes, or it stays silent
    await tap("Box: acme-grape", [grapeBox]);
    expect(live).toHaveTextContent("$47.00 a box = $3.92 a piece");
  });

  it("a cost under one cent shows what is saved, not $0.00", async () => {
    await preview([{ ...grapeBox, name: "acme-straw", piece: 0.0021, box: 1 }]);
    expect(line("acme-straw")).toHaveTextContent("$1.00 a box = $0.0021 a piece");
  });

  it("shows 5, then all of them", async () => {
    await preview(
      Array.from({ length: 128 }, (_, i) => ({ ...grape, row: i + 2, name: `acme-${i}` })),
    );
    expect(within(list()!).getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(button("Show all 128"));
    expect(within(list()!).getAllByRole("listitem")).toHaveLength(128);
    expect(button("Show the first 5")).toHaveAttribute("aria-expanded", "true");
  });

  it.each([
    [null, 47, "Cost: none → $47.00"],
    ["47.0000", 3.9167, "Cost: $47.00 → $3.92"],
    [null, 0.0021, "Cost: none → $0.0021"],
    ["3.9200", 3.9167, "Cost: $3.92 → $3.9167"],
  ])("the changes column reads in plain words: %s to %s", async (from, to, words) => {
    const r = result();
    (r.data.rows as unknown[]).push({
      row: 2,
      label: "acme-grape",
      action: "update",
      changes: { standardCost: { from, to } },
    });
    post.mockResolvedValueOnce(r);
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={[]}
        testIdPrefix="p"
      />,
    );
    pick();
    fireEvent.click(screen.getByTestId("p-preview-button"));
    expect(await screen.findByTestId("p-row-2")).toHaveTextContent(words);
  });

  it("no such product: no line and no list", async () => {
    await preview();
    expect(list()).toBeNull();
    expect(screen.queryByText(ADVICE)).toBeNull();
  });
});
