import * as React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { ImportCsvPanel, type ImportCsvResult } from "./ImportCsvPanel";
import { downloadCsv } from "@/lib/export";

const post = jest.fn();
const toast = jest.fn();

jest.mock("@/lib/export", () => ({ downloadCsv: jest.fn() }));
jest.mock("@/lib/api-client", () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));

const columns = [
  { field: "name", canonical: "Item Name", aliases: ["Item Name", "Name"] },
  { field: "sku", canonical: "SKU", aliases: ["SKU", "Item Code"] },
];

const csvFile = () => new File(["Item Name,SKU\nWidget,W-1"], "products.csv", { type: "text/csv" });

function pickFile(prefix: string) {
  const input = screen.getByTestId(`${prefix}-file-input`) as HTMLInputElement;
  fireEvent.change(input, { target: { files: [csvFile()] } });
}

const previewResult: ImportCsvResult = {
  created: 1,
  updated: 0,
  unchanged: 0,
  skipped: 0,
  errors: [],
  rows: [
    {
      row: 1,
      label: "Widget",
      action: "create",
      changes: { pricePerUnit: { from: null, to: 9.5 } },
    },
  ],
  skippedRows: [],
  warnings: [],
  unknownColumns: [],
  dryRun: true,
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("ImportCsvPanel", () => {
  it("previews with dryRun=true and renders the row plan", async () => {
    post.mockResolvedValueOnce({ data: previewResult });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toBe("/import/products?dryRun=true");

    expect(await screen.findByTestId("products-results-table")).toBeInTheDocument();
    expect(screen.getByTestId("products-row-1")).toHaveTextContent("Widget");
    expect(screen.getByTestId("products-row-1")).toHaveTextContent("create");
    expect(screen.getByTestId("products-row-1")).toHaveTextContent("pricePerUnit");
  });

  it("imports with dryRun=false after a preview and shows the final result", async () => {
    post.mockResolvedValueOnce({ data: previewResult });
    post.mockResolvedValueOnce({
      data: { ...previewResult, dryRun: false },
    });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId("products-import-button"));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][0]).toBe("/import/products?dryRun=false");

    await waitFor(() =>
      expect(screen.getByTestId("products-summary")).toHaveTextContent("Import complete"),
    );
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Products imported" }));
  });

  it("disables Import until a preview has run", () => {
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );
    pickFile("products");
    expect(screen.getByTestId("products-import-button")).toBeDisabled();
  });

  // SA-1193: a gated column no longer answers 403 (it is skipped and named); the generic 403 fallback stays for role refusals.
  it("renders a blocking gate error on a 403 and does not show a preview table", async () => {
    post.mockRejectedValueOnce({
      response: {
        status: 403,
        data: { message: "Only an admin can import products" },
      },
    });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));

    const gate = await screen.findByTestId("products-gate-error");
    expect(gate).toHaveTextContent("Only an admin can import products");
    expect(screen.queryByTestId("products-results-table")).not.toBeInTheDocument();
    expect(screen.getByTestId("products-import-button")).toBeDisabled();
  });

  it.each([400, 413])(
    "B986: a %i failure toasts ONE fixed sentence that says what to fix, never the server message",
    async (status) => {
      post.mockRejectedValueOnce({
        response: { status, data: { message: "secret parser detail at row 9" } },
      });
      render(
        <ImportCsvPanel
          template={{ headers: ["Item Name"], fileName: "t.csv" }}
          endpoint="/import/products"
          title="Products"
          columns={columns}
          testIdPrefix="products"
        />,
      );
      pickFile("products");
      fireEvent.click(screen.getByTestId("products-preview-button"));
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const t = toast.mock.calls[0][0];
      expect(t.description).toBe(
        "The file couldn't be read. Check that it is a CSV that follows the template, and split a very large file into smaller ones.",
      );
      expect(JSON.stringify(t)).not.toContain("secret parser detail");
    },
  );

  it("B986: any other import failure is the shared generic copy", async () => {
    post.mockRejectedValueOnce({ response: { status: 500, data: { message: "db down" } } });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );
    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0].description).toBe(
      "Something went wrong on our side, and this may not have gone through. Refresh to check, then try again.",
    );
  });

  it("renders unknown columns and warnings from the plan", async () => {
    post.mockResolvedValueOnce({
      data: {
        ...previewResult,
        unknownColumns: ["Average Cost"],
        warnings: ["Tobacco licence expired 2026-01-01"],
      },
    });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));

    expect(await screen.findByTestId("products-unknown-columns")).toHaveTextContent("Average Cost");
    expect(screen.getByTestId("products-warnings")).toHaveTextContent("Tobacco licence expired");
  });

  it("renders notes, not legacy warnings, when both arrive", async () => {
    post.mockResolvedValueOnce({
      data: {
        ...previewResult,
        rows: [
          {
            ...previewResult.rows[0],
            warnings: ["legacy row."],
            notes: [{ text: "Row note.", next: "Do row fix." }],
          },
        ],
        warnings: ["legacy A."],
        notes: [{ text: "A.", next: "Do B." }],
      },
    });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));

    const box = await screen.findByTestId("products-warnings");
    expect(box).toHaveTextContent("A. Do B.");
    expect(box).not.toHaveTextContent("legacy A.");
    expect(screen.getByText(/Row note\./)).toBeInTheDocument();
    expect(screen.queryByText(/legacy row\./)).toBeNull();
  });

  it("W-2410: a row's note shows its text in the table; its next step is one tap away", async () => {
    post.mockResolvedValueOnce({
      data: {
        ...previewResult,
        rows: [
          {
            ...previewResult.rows[0],
            notes: [{ text: "Row note.", next: "Do row fix." }],
          },
        ],
      },
    });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));

    expect(await screen.findByText(/Row note\./)).toBeVisible();
    const action = screen.getByText("Do row fix.");
    expect(action).not.toBeVisible();
    fireEvent.click(screen.getByText(/Row note\./));
    expect(action).toBeVisible();
  });

  it("W-2410: with two notes on a row, each next step opens under its own note; an empty step is plain text", async () => {
    post.mockResolvedValueOnce({
      data: {
        ...previewResult,
        rows: [
          {
            ...previewResult.rows[0],
            notes: [
              { text: "First note.", next: "If first, do one." },
              { text: "Second note.", next: "If second, do two." },
              { text: "Third note.", next: "" },
            ],
          },
        ],
      },
    });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));

    const first = (await screen.findByText(/First note\./)).closest("details") as HTMLElement;
    const second = screen.getByText(/Second note\./).closest("details") as HTMLElement;
    expect(first).not.toBe(second);
    expect(screen.queryByText("What to do")).toBeNull();
    fireEvent.click(screen.getByText(/Second note\./));
    expect(within(second).getByText("If second, do two.")).toBeVisible();
    expect(screen.getByText("If first, do one.")).not.toBeVisible();
    expect(first).toContainElement(screen.getByText("If first, do one."));
    expect(screen.getByText(/Third note\./).closest("details")).toBeNull();
  });

  it("I4: renders skippedRows and errors, and a row the real import failed shows as skip with its reason", async () => {
    // A real-run failure: the API replaces that row's plan entry with action:"skip" + reason
    // (never leaves a stale "create"/"update" badge with the reason reachable only via the
    // summary count) — the panel must surface it from `rows`, plus the dedicated
    // `skippedRows`/`errors` surfaces.
    post.mockResolvedValueOnce({
      data: {
        ...previewResult,
        dryRun: false,
        created: 0,
        skipped: 1,
        errors: ["Widget: SKU already exists"],
        rows: [{ row: 1, label: "Widget", action: "skip", reason: "SKU already exists" }],
        skippedRows: [{ row: 1, label: "Widget", reason: "SKU already exists" }],
      },
    });
    render(
      <ImportCsvPanel
        template={{ headers: ["Item Name"], fileName: "t.csv" }}
        endpoint="/import/products"
        title="Products"
        columns={columns}
        testIdPrefix="products"
      />,
    );

    pickFile("products");
    fireEvent.click(screen.getByTestId("products-preview-button"));

    await screen.findByTestId("products-results-table");
    expect(screen.getByTestId("products-row-1")).toHaveTextContent("skip");
    expect(screen.getByTestId("products-row-1")).toHaveTextContent("SKU already exists");
    expect(screen.getByTestId("products-skipped-rows")).toHaveTextContent("SKU already exists");
    expect(screen.getByTestId("products-errors")).toHaveTextContent("SKU already exists");
  });
});

describe("ImportCsvPanel: download template", () => {
  it("downloads the header row it was given, with no rows", () => {
    render(
      <ImportCsvPanel
        endpoint="/import/products"
        title="Products"
        columns={[]}
        template={{ headers: ["Item Name", "SKU"], fileName: "products-template.csv" }}
        testIdPrefix="tpl"
      />,
    );
    fireEvent.click(screen.getByTestId("tpl-template"));
    expect(downloadCsv).toHaveBeenCalledWith("products-template.csv", ["Item Name", "SKU"], []);
  });
});

describe("ImportCsvPanel: accepted-columns count", () => {
  it("counts the customer template's headers (aliased + read-by-name), not just the alias list", () => {
    const { CUSTOMER_IMPORT_COLUMNS, CUSTOMER_IMPORT_TEMPLATE_HEADERS } =
      jest.requireActual("@routeflow/types");
    render(
      <ImportCsvPanel
        endpoint="/import/contacts"
        title="Customers"
        columns={CUSTOMER_IMPORT_COLUMNS}
        template={{ headers: CUSTOMER_IMPORT_TEMPLATE_HEADERS, fileName: "c.csv" }}
        testIdPrefix="cnt"
      />,
    );
    expect(CUSTOMER_IMPORT_TEMPLATE_HEADERS.length).toBeGreaterThan(CUSTOMER_IMPORT_COLUMNS.length);
    expect(screen.getByTestId("cnt-columns-toggle")).toHaveTextContent(
      `Accepted columns (${CUSTOMER_IMPORT_TEMPLATE_HEADERS.length})`,
    );
    fireEvent.click(screen.getByTestId("cnt-columns-toggle"));
    const items = screen.getByTestId("cnt-columns-help").querySelectorAll("li");
    expect(items).toHaveLength(CUSTOMER_IMPORT_TEMPLATE_HEADERS.length);
    expect(screen.getByTestId("cnt-columns-help")).toHaveTextContent("Billing City");
  });
});
