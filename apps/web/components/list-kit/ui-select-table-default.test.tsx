import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ColumnDef } from "@tanstack/react-table";
import { Select, Table } from "@routeflow/ui";
import { ClearFiltersButton } from "./ClearFiltersButton";

// OB-6: Select size, Table rowClassName, ClearFiltersButton. Default-output pins are hard-coded
// from a run on the unchanged master code.

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
];

type Row = { id: string; name: string };
const COLUMNS: ColumnDef<Row, unknown>[] = [{ accessorKey: "name", header: "Name" }];
const DATA: Row[] = [
  { id: "1", name: "Acme One" },
  { id: "2", name: "Acme Two" },
];

const SELECT_MD_CLASS =
  "h-10 w-full appearance-none rounded border border-field bg-white px-3 pr-8 text-sm text-navy transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent";
const ROW_CLASS_PLAIN = "transition-colors";
const ROW_CLASS_CLICKABLE = "transition-colors cursor-pointer hover:bg-surface-raised";

describe("Select (OB-6)", () => {
  it("default output is unchanged without size", () => {
    render(<Select aria-label="s" options={OPTIONS} />);
    expect(screen.getByLabelText("s").className).toBe(SELECT_MD_CLASS);
  });

  it("size=md equals the default", () => {
    render(<Select aria-label="s" size="md" options={OPTIONS} />);
    expect(screen.getByLabelText("s").className).toBe(SELECT_MD_CLASS);
  });

  it("size=sm adds compact classes and no size attribute on the select", () => {
    render(<Select aria-label="s" size="sm" options={OPTIONS} />);
    const el = screen.getByLabelText("s");
    expect(el.className).toContain("h-8");
    expect(el.className).not.toContain("h-10");
    expect(el.hasAttribute("size")).toBe(false);
  });
});

describe("Table (OB-6)", () => {
  it("body row classes are unchanged without rowClassName", () => {
    render(<Table data={DATA} columns={COLUMNS} />);
    const rows = screen.getAllByText(/Acme/).map((c) => c.closest("tr") as HTMLElement);
    expect(rows.map((r) => r.className)).toEqual([ROW_CLASS_PLAIN, ROW_CLASS_PLAIN]);
  });

  it("clickable row classes are unchanged without rowClassName", () => {
    render(<Table data={DATA} columns={COLUMNS} onRowClick={() => undefined} />);
    const row = screen.getByText("Acme One").closest("tr") as HTMLElement;
    expect(row.className).toBe(ROW_CLASS_CLICKABLE);
  });

  it("rowClassName lands on each row", () => {
    render(
      <Table
        data={DATA}
        columns={COLUMNS}
        rowClassName={(row) => (row.original.id === "2" ? "row-flag" : undefined)}
      />,
    );
    expect((screen.getByText("Acme One").closest("tr") as HTMLElement).className).toBe(
      ROW_CLASS_PLAIN,
    );
    expect((screen.getByText("Acme Two").closest("tr") as HTMLElement).className).toBe(
      `${ROW_CLASS_PLAIN} row-flag`,
    );
  });
});

describe("ClearFiltersButton (OB-6)", () => {
  it("renders nothing when inactive", () => {
    const { container } = render(<ClearFiltersButton active={false} onClear={() => undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders the default label when active and click calls onClear", () => {
    const onClear = jest.fn();
    render(<ClearFiltersButton active onClear={onClear} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("uses a custom label", () => {
    render(<ClearFiltersButton active onClear={() => undefined} label="Reset" />);
    expect(screen.getByRole("button", { name: "Reset" })).toBeTruthy();
  });
});
