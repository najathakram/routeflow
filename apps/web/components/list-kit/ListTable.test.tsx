import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ColumnDef, SortingState } from "@tanstack/react-table";
import { ListTable } from "./ListTable";
import type { ListKitColumn } from "./useListKit";

// SA-1300 K11 and K2 through the kit: a column sorts only with a server sort key, the rows keep
// the server's order, and a hidden column is not rendered.

type Row = { number: string; customer: string; amount: number };
const data: Row[] = [
  { number: "CN-2", customer: "Acme Two", amount: 5 },
  { number: "CN-1", customer: "Acme One", amount: 9 },
];
const columns: ColumnDef<Row, unknown>[] = [
  { id: "number", accessorKey: "number", header: "Credit note" },
  { id: "customer", accessorKey: "customer", header: "Customer" },
  { id: "amount", accessorKey: "amount", header: "Amount" },
];
const kitColumns: readonly ListKitColumn[] = [
  { id: "number", label: "Credit note", hideable: false, sortKey: "creditNoteNumber" },
  { id: "customer", label: "Customer", hideable: true },
  { id: "amount", label: "Amount", hideable: true, sortKey: "amount" },
];

function setup(columnVisibility = {}, sorting: SortingState = []) {
  const onSortingChange = jest.fn();
  render(
    <ListTable
      data={data}
      columns={columns}
      kitColumns={kitColumns}
      kit={{ sorting, onSortingChange, columnVisibility }}
    />,
  );
  return { onSortingChange };
}

const firstCells = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).getAllByRole("cell")[0]!.textContent);

describe("ListTable", () => {
  it("K11: a column without a sort key shows no sort and has no handler", () => {
    const { onSortingChange } = setup();
    const header = screen.getByRole("columnheader", { name: "Customer" });
    expect(header).not.toHaveAttribute("aria-sort");
    fireEvent.click(header);
    expect(onSortingChange).not.toHaveBeenCalled();
  });

  it("a column with a sort key hands the click to the kit", () => {
    const { onSortingChange } = setup();
    const header = screen.getByRole("columnheader", { name: /Amount/ });
    expect(header).toHaveAttribute("aria-sort", "none");
    fireEvent.click(header);
    expect(onSortingChange).toHaveBeenCalledTimes(1);
  });

  it("keeps the server's row order under an active sort", () => {
    // Amount descending in the browser would put CN-1 (9) first; the server's order is kept.
    setup({}, [{ id: "amount", desc: true }]);
    expect(screen.getByRole("columnheader", { name: /Amount/ })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    expect(firstCells()).toEqual(["CN-2", "CN-1"]);
  });

  it("a hidden column is not rendered", () => {
    setup({ customer: false });
    expect(screen.queryByRole("columnheader", { name: "Customer" })).toBeNull();
    expect(screen.queryByText("Acme Two")).toBeNull();
  });
});
