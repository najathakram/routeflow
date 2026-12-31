/** W-3683: one line of the order as the Save would store it (never a cancelled one). */
export interface OrderEditTotalLine {
  /** A stored line keeps its id on a staff save; an added line's id, and every id on a portal save, is thrown away. */
  id: string;
  /** null: an unlisted line. */
  productId: string | null;
  /** Pieces. */
  qty: number;
  freeUnits: number;
  /** The price the Save would store: a quantity deal can change it. */
  unitPrice: number;
  subtotal: number;
}

/**
 * W-3683: the answer of `POST /orders/:id/items/total` and `POST /buyer/orders/:id/items/total`. The body is the Save's
 * own; nothing is saved. Lines come in the order's own line order, added lines last, in the body's order.
 */
export interface OrderEditTotal {
  subtotal: number;
  /** The order's stored tax, without `categoryTax`. */
  tax: number;
  categoryTax: number;
  shippingFee: number;
  discount: number;
  total: number;
  lines: OrderEditTotalLine[];
}
