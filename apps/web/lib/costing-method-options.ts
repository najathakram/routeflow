import type { SelectableCostingMethod } from "@routeflow/types";

/**
 * The costing methods a product can be given, with the labels both pickers show (product create and the product
 * page's Costing method card). FIFO and LIFO are retired and never listed (SA-804 (1)); the list is held equal to
 * `SELECTABLE_COSTING_METHODS` by costing-picker-retired.test.ts.
 */
export const COSTING_METHOD_OPTIONS: ReadonlyArray<{
  value: SelectableCostingMethod;
  label: string;
}> = [
  { value: "AVCO", label: "AVCO — weighted average cost" },
  { value: "LAST_COST", label: "Last cost — most recent purchase price" },
  { value: "STANDARD", label: "Standard cost" },
];
