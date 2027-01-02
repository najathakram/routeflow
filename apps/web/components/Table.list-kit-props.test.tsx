import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Table } from "@routeflow/ui/web";
import type { ColumnDef, SortingState } from "@tanstack/react-table";

// SA-1300 K1-K3: the list kit's new Table props are default-off. A caller that passes none of them
// gets today's browser sort; a kit caller can hand sorting to the server and hide columns.

type Row = { name: string; qty: number };
const data: Row[] = [
  { name: "Bravo", qty: 2 },
  { name: "Alpha", qty: 3 },
  { name: "Charlie", qty: 1 },
];
const columns: ColumnDef<Row, unknown>[] = [
  { id: "name", accessorKey: "name", header: "Name" },
  { id: "qty", accessorKey: "qty", header: "Qty" },
];

function bodyNames(): string[] {
  const rows = screen.getAllByRole("row").slice(1);
  return rows.map((r) => within(r).getAllByRole("cell")[0]!.textContent ?? "");
}

describe("Table list-kit props (SA-1300)", () => {
  it("K1: with none of the new props, a header click still sorts in the browser and sets aria-sort", () => {
    render(<Table data={data} columns={columns} />);
    const header = screen.getByRole("columnheader", { name: /Name/ });
    expect(header).toHaveAttribute("aria-sort", "none");
    fireEvent.click(header);
    expect(bodyNames()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect(header).toHaveAttribute("aria-sort", "ascending");
  });

  it("K2: with manualSorting the rows keep the server's order and onSortingChange is called", () => {
    const onSortingChange = jest.fn();
    const sorting: SortingState = [{ id: "name", desc: false }];
    render(
      <Table
        data={data}
        columns={columns}
        manualSorting
        sorting={sorting}
        onSortingChange={onSortingChange}
      />,
    );
    const header = screen.getByRole("columnheader", { name: /Name/ });
    expect(header).toHaveAttribute("aria-sort", "ascending");
    expect(bodyNames()).toEqual(["Bravo", "Alpha", "Charlie"]);
    fireEvent.click(header);
    expect(onSortingChange).toHaveBeenCalledTimes(1);
    expect(bodyNames()).toEqual(["Bravo", "Alpha", "Charlie"]);
  });

  it("K3: a hidden column renders no header and no cell", () => {
    render(<Table data={data} columns={columns} columnVisibility={{ qty: false }} />);
    expect(screen.queryByRole("columnheader", { name: /Qty/ })).toBeNull();
    expect(screen.queryByText("2")).toBeNull();
    expect(screen.getByRole("columnheader", { name: /Name/ })).toBeInTheDocument();
  });

  it("K3: without columnVisibility every column renders", () => {
    render(<Table data={data} columns={columns} />);
    expect(screen.getByRole("columnheader", { name: /Qty/ })).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("K3: the empty row spans only the visible columns", () => {
    render(<Table data={[]} columns={columns} columnVisibility={{ qty: false }} />);
    expect(screen.getByText("No data available").closest("td")).toHaveAttribute("colspan", "1");
  });
});

describe("Table sub rows (W-4027)", () => {
  type Main = Row & { inside?: Main[] };
  const mains: Main[] = [
    {
      name: "Bravo",
      qty: 2,
      inside: [
        { name: "Zulu", qty: 9 },
        { name: "Echo", qty: 8 },
      ],
    },
    { name: "Alpha", qty: 3, inside: [{ name: "Hidden", qty: 1 }] },
  ];
  const table = (open: Record<string, boolean>) => (
    <Table
      data={mains}
      columns={columns as ColumnDef<Main, unknown>[]}
      subRows={{ id: (r) => r.name, of: (r) => r.inside, open }}
    />
  );

  it("draws the rows inside an open row, and a sort keeps them under it", () => {
    const { rerender } = render(table({}));
    expect(bodyNames()).toEqual(["Bravo", "Alpha"]);
    rerender(table({ Bravo: true }));
    expect(bodyNames()).toEqual(["Bravo", "Zulu", "Echo", "Alpha"]);
    fireEvent.click(screen.getByRole("columnheader", { name: /Name/ }));
    expect(bodyNames()).toEqual(["Alpha", "Bravo", "Echo", "Zulu"]);
  });
});
