/** W-4027: POST /products/bulk-category. All or nothing: with a name in `regulated`, or any `gone`, nothing was written. */
export interface BulkSetCategoryResult {
  changed: number;
  /** Had the category already. */
  unchanged: number;
  /** Products whose regulated type gives their category. */
  regulated: string[];
  /** Products that aren't there any more. */
  gone: number;
}

/** POST /products/bulk-category/undo. */
export interface UndoSetCategoryResult {
  changed: number;
  /** Changed by somebody since: left as they are. */
  kept: string[];
}
