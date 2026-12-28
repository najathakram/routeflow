import * as React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { ImportCostQuestion } from "@routeflow/types";
import { ImportCsvPanel } from "./ImportCsvPanel";

// W-3297: one question per file about the Cost column. A tap previews again with the answer, and Import sends the same
// answer. Until a tap, Import stays enabled and sends what it always sent.

const post = jest.fn();
jest.mock("@/lib/export", () => ({ downloadCsv: jest.fn() }));
jest.mock("@/lib/api-client", () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));

const result = (costQuestion?: ImportCostQuestion, dryRun = true) => ({
  data: {
    created: 0,
    updated: 1,
    errors: [],
    rows: [],
    skippedRows: [],
    warnings: [],
    unknownColumns: [],
    dryRun,
    ...(costQuestion ? { costQuestion } : {}),
  },
});
const ask: ImportCostQuestion = {
  doubtful: 510,
  boxed: 510,
  example: { cost: 47, pack: 12, price: 48, turns: true },
  rows: [
    {
      row: 1,
      name: "acme-cola",
      per: "piece",
      piece: 47,
      box: 564,
      doubtful: true,
      different: false,
    },
  ],
};
const question = () =>
  screen.queryByRole("group", { name: "Is the cost for a box or for one piece?" });
const button = (name: string) => within(question()!).getByRole("button", { name });
const ASKED = "The question above asks if the cost is for a box or for one piece.";
const FOR_BOX = "For a box: about $3.92 a piece";
const FOR_PIECE = "For one piece: $564.00 a box";

const pick = () =>
  fireEvent.change(screen.getByTestId("p-file-input"), {
    target: { files: [new File(["Name,Cost\nacme-cola,47"], "p.csv", { type: "text/csv" })] },
  });
async function preview(q?: ImportCostQuestion) {
  post.mockResolvedValueOnce(result(q));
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
const sentRows = () => post.mock.calls.map(([, body]) => (body as FormData).get("costRows"));
const urls = () => post.mock.calls.map(([u]) => u);

beforeEach(() => jest.clearAllMocks());

describe("ImportCsvPanel: is the cost for a box or for one piece?", () => {
  it("asks with the file's figures; Import stays enabled and sends no answer", async () => {
    await preview(ask);
    expect(question()).toHaveTextContent(
      "This file says $47.00. The product has 12 in a box, and a box sells for $48.00. “For a box” changes only products whose stored cost fits it. Below, you can choose for each product.",
    );
    expect(button(FOR_BOX)).toHaveAttribute("aria-pressed", "false");
    expect(button(FOR_PIECE)).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: /that look wrong/ })).toBeNull();

    expect(screen.getByTestId("p-import-button")).toBeEnabled();
    post.mockResolvedValueOnce(result(ask, false));
    fireEvent.click(screen.getByTestId("p-import-button"));
    await waitFor(() => expect(question()).toBeNull());
    expect(urls()).toEqual(["/import/products?dryRun=true", "/import/products?dryRun=false"]);
  });

  it("a tap previews again with the answer, and Import sends the same one", async () => {
    await preview(ask);
    post.mockResolvedValueOnce(result({ ...ask, answer: "box" }));
    fireEvent.click(button(FOR_BOX));
    await waitFor(() => expect(button(FOR_BOX)).toHaveAttribute("aria-pressed", "true"));
    await waitFor(() => expect(screen.getByTestId("p-import-button")).toBeEnabled());

    post.mockResolvedValueOnce(result(ask, false));
    fireEvent.click(screen.getByTestId("p-import-button"));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(urls().slice(1)).toEqual([
      "/import/products?dryRun=true&costIsPer=box",
      "/import/products?dryRun=false&costIsPer=box",
    ]);
  });

  it("the answer can be changed before the import", async () => {
    await preview({ ...ask, answer: "box" });
    post.mockResolvedValueOnce(result({ ...ask, answer: "piece" }));
    fireEvent.click(button(FOR_PIECE));
    await waitFor(() => expect(button(FOR_PIECE)).toHaveAttribute("aria-pressed", "true"));
    expect(button(FOR_BOX)).toHaveAttribute("aria-pressed", "false");
    expect(urls()[1]).toBe("/import/products?dryRun=true&costIsPer=piece");
  });

  it("a failed second preview keeps the answer the figures on the page were made with", async () => {
    await preview(ask);
    post.mockRejectedValueOnce(new Error("network"));
    fireEvent.click(button(FOR_BOX));
    await waitFor(() => expect(screen.getByTestId("p-import-button")).toBeEnabled());
    expect(button(FOR_BOX)).toHaveAttribute("aria-pressed", "false");
  });

  it("the line that takes the focus after Preview says there is a question, until it is answered", async () => {
    await preview(ask);
    const line = screen.getByTestId("p-summary");
    expect(line).toHaveFocus();
    expect(line).toHaveTextContent(ASKED);
    post.mockResolvedValueOnce(result({ ...ask, answer: "box" }));
    fireEvent.click(button(FOR_BOX));
    await waitFor(() => expect(screen.getByTestId("p-summary")).not.toHaveTextContent(ASKED));
  });

  it("another file starts without an answer", async () => {
    await preview({ ...ask, answer: "box" });
    pick();
    expect(question()).toBeNull();
    post.mockResolvedValueOnce(result(ask));
    fireEvent.click(screen.getByTestId("p-preview-button"));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(urls()[1]).toBe("/import/products?dryRun=true");
  });

  it("a preview that lands after another file was picked is dropped, answer and all", async () => {
    await preview(ask);
    let land!: (r: unknown) => void;
    post.mockReturnValueOnce(new Promise((r) => (land = r)));
    fireEvent.click(button(FOR_BOX));
    pick();
    land(result({ ...ask, answer: "box" }));
    await waitFor(() => expect(screen.getByTestId("p-preview-button")).toBeEnabled());
    expect(question()).toBeNull();
    expect(screen.getByTestId("p-import-button")).toBeDisabled();
  });

  describe("the list of products", () => {
    const grape = {
      row: 2,
      name: "acme-grape",
      per: "box",
      piece: 3.9167,
      box: 47,
      doubtful: true,
    };
    const cheap = {
      row: 3,
      name: "acme-cheap",
      per: "box",
      piece: 0.2917,
      box: 3.5,
      doubtful: true,
    };
    const two = {
      ...ask,
      doubtful: 2,
      boxed: 2,
      answer: "box",
      rows: [grape, cheap],
    } as ImportCostQuestion;
    const fixed = {
      ...two,
      rows: [grape, { ...cheap, per: "piece", piece: 3.5, box: 42, chosen: true }],
    } as ImportCostQuestion;
    const line = (name: string) => within(question()!).getByText(name).closest("li")!;

    it("says per product what is saved, from the server's figures", async () => {
      await preview(fixed);
      expect(line("acme-grape")).toHaveTextContent("$47.00 a box = $3.92 a piece");
      expect(line("acme-cheap")).toHaveTextContent("$3.50 a piece = $42.00 a box");
      expect(button("Box: acme-grape")).toHaveAttribute("aria-pressed", "true");
      expect(button("Piece: acme-grape")).toHaveAttribute("aria-pressed", "false");
      expect(button("Piece: acme-cheap")).toHaveAttribute("aria-pressed", "true");
    });

    it("a tap changes only that product, and Import sends the same choices", async () => {
      await preview(two);
      post.mockResolvedValueOnce(result(fixed));
      fireEvent.click(button("Piece: acme-cheap"));
      await waitFor(() =>
        expect(button("Piece: acme-cheap")).toHaveAttribute("aria-pressed", "true"),
      );
      expect(button(FOR_BOX)).toHaveAttribute("aria-pressed", "true"); // still the answer for the rest
      await waitFor(() => expect(screen.getByTestId("p-import-button")).toBeEnabled());
      post.mockResolvedValueOnce(result(fixed, false));
      fireEvent.click(screen.getByTestId("p-import-button"));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
      expect(urls().slice(1)).toEqual([
        "/import/products?dryRun=true&costIsPer=box",
        "/import/products?dryRun=false&costIsPer=box",
      ]);
      expect(sentRows()).toEqual([null, '{"3":"piece"}', '{"3":"piece"}']);
    });

    it("a second tap keeps the first one, and so does a big button", async () => {
      await preview(fixed);
      post.mockResolvedValueOnce(result(fixed));
      fireEvent.click(button("Piece: acme-grape"));
      await waitFor(() => expect(screen.getByTestId("p-import-button")).toBeEnabled());
      post.mockResolvedValueOnce(result({ ...fixed, answer: "piece" }));
      fireEvent.click(button(FOR_PIECE));
      await waitFor(() => expect(button(FOR_PIECE)).toHaveAttribute("aria-pressed", "true"));
      expect(sentRows()).toEqual([null, '{"2":"piece","3":"piece"}', '{"3":"piece"}']);
    });

    it("one line names how many to check; none, no line", async () => {
      const marked = (...on: boolean[]) =>
        ({ ...two, rows: [grape, cheap].map((x, i) => ({ ...x, different: on[i] })) }) as never;
      await preview(marked(true, true));
      expect(question()).toHaveTextContent("2 products look different. Check them first.");
      post.mockResolvedValueOnce(result(marked(false, true)));
      fireEvent.click(button("Piece: acme-grape"));
      await waitFor(() =>
        expect(question()).toHaveTextContent("1 product looks different. Check it first."),
      );
      post.mockResolvedValueOnce(result(marked(false, false)));
      fireEvent.click(button("Piece: acme-cheap"));
      await waitFor(() => expect(question()).not.toHaveTextContent(/different/));
    });

    it("for a box: says how many stay as written, and what to do", async () => {
      const loss = { ...cheap, name: "acme-loss", per: "piece", piece: 6, box: 72 };
      await preview({ ...two, rows: [loss, grape] } as never);
      expect(question()).toHaveTextContent(
        "1 product stays as written, because its cost may not be for a box. If it is, choose Box on the product, or put the cost in the file's Cost per box column and import again.",
      );
      post.mockResolvedValueOnce(
        result({ ...two, rows: [loss, { ...loss, row: 9, name: "acme-9" }] } as never),
      );
      fireEvent.click(button(FOR_BOX));
      await waitFor(() =>
        expect(question()).toHaveTextContent(
          "2 products stay as written, because their costs may not be for a box. If they are, choose Box on each product, or put the costs in the file's Cost per box column and import again.",
        ),
      );
      const rows = [{ ...loss, chosen: true }];
      post.mockResolvedValueOnce(result({ ...two, rows } as never));
      fireEvent.click(button("Piece: acme-loss"));
      await waitFor(() => expect(question()).not.toHaveTextContent(/as written/));
    });

    it("a line about one product has that product in sight, wherever it is in the list", async () => {
      const rows = Array.from({ length: 128 }, (_, i) => ({ ...grape, row: i, name: `acme-${i}` }));
      Object.assign(rows[90], { per: "piece" });
      Object.assign(rows[100], { different: true });
      await preview({ ...two, rows } as ImportCostQuestion);
      expect(question()).toHaveTextContent("1 product looks different. Check it first.");
      expect(question()).toHaveTextContent("1 product stays as written");
      expect(within(question()!).getAllByRole("listitem")).toHaveLength(7);
      line("acme-100");

      const boxed = rows.map((r) =>
        r.name === "acme-90" ? { ...r, per: "box", chosen: true } : r,
      );
      post.mockResolvedValueOnce(result({ ...two, rows: boxed } as ImportCostQuestion));
      fireEvent.click(button("Box: acme-90"));
      await waitFor(() => expect(question()).not.toHaveTextContent("as written"));
      expect(button("Box: acme-90")).toHaveAttribute("aria-pressed", "true"); // still in sight
    });

    it("no product the big button turns: it shows no figure", async () => {
      const example = { cost: 33, pack: 2, price: 48, turns: false };
      await preview({ ...two, answer: undefined, example } as never);
      button("For a box");
      button("For one piece: $66.00 a box");
    });

    it("the new figure of a tapped product is read out, and only that one", async () => {
      await preview(two);
      let land!: (r: unknown) => void;
      post.mockReturnValueOnce(new Promise((r) => (land = r)));
      fireEvent.click(button("Piece: acme-cheap"));
      const live = () => question()!.querySelectorAll("li [aria-live=polite]");
      expect(live()).toHaveLength(1); // before the figure changes, or a screen reader stays silent
      land(result(fixed));
      await waitFor(() => expect(live()[0]).toHaveTextContent("$3.50 a piece = $42.00 a box"));
    });

    it("a cost under one cent shows what is saved, not $0.00", async () => {
      const tiny = { ...grape, name: "acme-straw", piece: 0.0021, box: 1 };
      await preview({
        ...two,
        example: { cost: 1, pack: 480, price: 1.2, turns: true },
        rows: [tiny],
      } as never);
      expect(line("acme-straw")).toHaveTextContent("$1.00 a box = $0.0021 a piece");
      button("For a box: about $0.0021 a piece");
    });

    it("a tap before any answer sends that product only; the question stays open for the rest", async () => {
      const open = { ...two, answer: undefined } as ImportCostQuestion;
      await preview(open);
      post.mockResolvedValueOnce(
        result({ ...open, rows: [{ ...grape, chosen: true }, cheap] } as never),
      );
      fireEvent.click(button("Box: acme-grape"));
      await waitFor(() => expect(screen.getByTestId("p-import-button")).toBeEnabled());
      expect(urls()[1]).toBe("/import/products?dryRun=true");
      expect(sentRows()[1]).toBe('{"2":"box"}');
      expect(screen.getByTestId("p-summary")).toHaveTextContent(ASKED);
    });

    it("every doubtful product chosen on its own: nothing is left to ask", async () => {
      const rows = [grape, cheap].map((x) => ({ ...x, chosen: true }));
      await preview({ ...two, answer: undefined, rows } as ImportCostQuestion);
      expect(screen.getByTestId("p-summary")).not.toHaveTextContent(ASKED);
    });

    it("shows 5, then all of them", async () => {
      const rows = Array.from({ length: 128 }, (_, i) => ({
        ...grape,
        row: i + 2,
        name: `acme-${i}`,
      }));
      await preview({ ...two, rows } as ImportCostQuestion);
      expect(within(question()!).getAllByRole("listitem")).toHaveLength(5);
      fireEvent.click(button("Show all 128"));
      expect(within(question()!).getAllByRole("listitem")).toHaveLength(128);
      expect(button("Show the first 5")).toHaveAttribute("aria-expanded", "true");
    });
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

  it("nothing to ask: no question", async () => {
    await preview();
    expect(question()).toBeNull();
    expect(screen.getByTestId("p-summary")).not.toHaveTextContent(ASKED);
  });
});
