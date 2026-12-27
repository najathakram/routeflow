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
  example: { cost: 47, pack: 12, price: 48 },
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
const urls = () => post.mock.calls.map(([u]) => u);

beforeEach(() => jest.clearAllMocks());

describe("ImportCsvPanel: is the cost for a box or for one piece?", () => {
  it("asks with the file's figures; Import stays enabled and sends no answer", async () => {
    await preview(ask);
    expect(question()).toHaveTextContent(
      "This file says $47.00. The product has 12 in a box, and a box sells for $48.00. Your answer applies to the Cost column for the boxed products in this file.",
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

  it("a mixed file offers only the ones that look wrong", async () => {
    await preview({ ...ask, doubtful: 380 });
    post.mockResolvedValueOnce(result({ ...ask, doubtful: 380, answer: "box-doubtful" }));
    fireEvent.click(button("For a box, only the 380 that look wrong"));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(urls()[1]).toBe("/import/products?dryRun=true&costIsPer=box-doubtful");
  });

  it("one that looks wrong reads as one", async () => {
    await preview({ ...ask, doubtful: 1 });
    button("For a box, only the 1 that looks wrong");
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

  it("nothing to ask: no question", async () => {
    await preview();
    expect(question()).toBeNull();
    expect(screen.getByTestId("p-summary")).not.toHaveTextContent(ASKED);
  });
});
