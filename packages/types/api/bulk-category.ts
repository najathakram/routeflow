/** W-4027: POST /products/bulk-category. `category`: as saved; `isNew`: no product had it. `unchanged` had it already; `regulated` (all names) keep their type's; `gone` aren't there. */
export interface BulkSetCategoryResult {
  category: string;
  isNew: boolean;
  changed: number;
  unchanged: number;
  regulated: string[];
  gone: number;
}
/** POST /products/bulk-category/undo. `kept`: the names of those somebody changed since, left as they are. */
export interface UndoSetCategoryResult {
  changed: number;
  kept: string[];
  /** Still `on` that many of the products put back; `admin`: only an account admin may take it off. */
  label?: { name: string; on: number; admin: boolean };
}
