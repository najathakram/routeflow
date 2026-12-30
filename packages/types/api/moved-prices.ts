/** W-3621: a line of a moved invoice: the price it moved with, and this customer's own. */
export interface MovedPrice {
  /** The invoice line as it is now. */
  id: string;
  /** The price it moved with. Absent: no record, or no line that matches. */
  was?: number;
  /** The reason it had then. */
  reason?: string | null;
  /** This customer's price today, in the line's own unit; with `back`, the one it had when it left this customer. */
  price?: number;
  back?: true;
  /** Its amount could not be put back exactly: named, no button. */
  left?: true;
  /** This customer's price couldn't be read just now: not the same as having none. */
  unread?: true;
}
