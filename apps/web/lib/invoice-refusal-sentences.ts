/** W-3624: the invoice doors' server sentences, matched whole, so no fact is lost. These read well and are shown as sent. */
const AS_SENT = [
  /^Invoice(?: is already fully paid|'s remaining balance is already reserved by unconfirmed payments)$/,
  /^A mixed-pack line can only change by whole boxes\.$|^This line's components no longer match its quantity\.$/,
  /^Use the dedicated 'Apply Credit Memo' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited\.$/,
  /^This invoice is already written off\.$|^A reason is required$|^Only DRAFT invoices can be edited$/,
  /^(?:Payment is voided — its check status can no longer change|Check status can only be set on CHECK payments)$/,
  /^This payment's rows belong to more than one customer, so its kept credit cannot be undone as one receipt\.$/,
  /^This credit memo has no active application to that invoice$|^Credit memo \S{1,40} came from a deleted invoice\. Void that credit memo first, then try again\.$/,
  /^Invoice discount \(\S+\) cannot exceed subtotal \(\S+\)\.$/,
  /^Line item "[\s\S]+" has a negative subtotal \(-[\d.]+\)\. Discount cannot exceed line total\.$/,
  /^Invoice (?:subtotal cannot be negative \(\S+\)\. Check the line discounts|total cannot be negative \(calculated: \S+\))\.$/,
  /^A line sold by the .+ (?:takes a quantity of .+ units and a price only — leave boxes, pieces and promotions out|needs a whole number of .+)\.$/,
  /^(?:[\d.]+ x .+ is [\d,]+ pieces —|This line's total is) over the [\d.,]+ (?:a single|one) line can hold\.$/,
  /^Saving cannot change the customer\. Use Change customer on the invoice to move it to another customer\.$/,
  /^This invoice has a line that isn't linked to your business, so it can't be edited safely\. Contact support\.$/,
  /^Selling by a unit can't be set on an invoice edit yet\.$|^The NSF fee line is never taxed — set its tax rate to 0\.$|^The (?:invoice discount|shipping fee) is not a valid number\.$/,
];
/** These carry a developer's word, so they are reworded: `$1` is a fact as sent, `{1}` a status in plain words. */
const REWORDED: Record<string, string> = {
  "Payment exceeds remaining balance of (\\d+\\.\\d\\d)":
    "This payment is more than the $$1 still open on this invoice. Enter $$1 or less.",
  "(check|paid)(?:Date|At) must be a real calendar da(?:te|y \\(YYYY-MM-DD\\))":
    "The $1 date isn't a real date. Pick it again.",
  "Cannot write off an invoice with status ([A-Z_]+)":
    "This invoice can't be written off. Its status is {1}.",
  "Cannot move check from ([A-Z]+) to ([A-Z]+)":
    "This check is {1} now, so it can't be marked {2}.",
  "Only SENT, VIEWED, or OVERDUE invoices with no payments can .+ Current status: ([A-Z_]+)":
    "Only a sent invoice with no payments can go back to draft. This one's status is {1}.",
  "Cannot revert to Draft: this invoice has payments recorded\\. Void it instead\\.":
    "This invoice has payments recorded, so it can't go back to draft. Void those payments first.",
  "This customer's pricing tier is invalid \\(must be 1-5\\) — fix it on the customer first\\.":
    "This customer's pricing tier isn't valid. Set it to 1 to 5 on the customer, then save again.",
  "The invoice changed while your edit was being applied — review it and try again\\.":
    "This invoice changed while your edit was being saved. Review it, then save again.",
  "set the box and piece count for (.+) to edit it":
    "Set the boxes and pieces for $1, then save again.",
  'Line "(.+)": unitsPerBox must be a whole number of 2 or more':
    "$1: the units per box must be a whole number, 2 or more.",
  'Line "(.+)": the split implies pack (\\d+) but this line\'s pack is (\\d+); .+':
    "$1: the boxes and pieces come to $2 per box, but this line has $3 per box. Check them.",
  'Line "(.+)": the pack (\\d+) disagrees with this line\'s own pack (\\d+)':
    "$1: $2 per box was sent, but this line has $3 per box. Check it, then save again.",
  'Line "(.+)": qty (\\S+) is not (\\d+) boxes x (\\d+) \\+ (\\d+) pieces':
    "$1: a quantity of $2 isn't $3 boxes of $4 plus $5 pieces. Check the counts.",
  'Line "(.+)": boxes/pieces given \\(boxes:(\\d+), pieces:(\\d+)\\) but no pack .+':
    "$1 has $2 boxes and $3 pieces, but its units per box aren't set. Set them, or enter only a quantity.",
  "Line (\\d+) \\w+ is not a valid number\\.":
    "Line $1 has a number that isn't valid. Check its quantity, price and discount.",
  ".+ holds a stored amount that is not a valid number; .+":
    "An amount already saved here isn't a valid number and has to be repaired. Contact support.",
  "The (\\S+) filing for this category is locked: .+":
    "The $1 filing is locked, so nothing dated in it can change.",
};
const word = (status: string) =>
  status === "PARTIAL" ? "part paid" : status.toLowerCase().replace("_", " ");

/** A field a person fills, as class-validator names it ("items.0.qty must not be less than 0.001"). */
const FIELD =
  /^(?:items\.(\d+)\.)?(?:(amount|reason|discount|shippingFee|qty|unitPrice|taxRate|notes|boxes|pieces|unitsPerBox|checkNumber|bankName|bankCharges|nsfFeeAmount|paidAt|issueDate|dueDate|shippingCarrier|shippingTrackingNumber|overrideReason) (must (?:not be (?:less|greater) than [\d.]+|be shorter than or equal to \d+ characters|be (?:a number|an integer number|a valid ISO 8601 date string).*))|(Tax rate can have at most .+))$/;
const refusedField = (text: unknown) => {
  const m = FIELD.exec(String(text));
  if (!m) return "";
  const name = m[2]
    ?.replace("qty", "quantity")
    .replace("paidAt", "payment date")
    .replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`);
  return `${m[1] ? `Line ${Number(m[1]) + 1}: ` : ""}${m[4] ?? `The ${name} ${m[3]}`}.`;
};

export function invoiceRefusalSentence(message: unknown): string | null {
  if (Array.isArray(message)) return message.map(refusedField).filter(Boolean).join(" ") || null;
  if (typeof message !== "string") return null;
  if (AS_SENT.some((re) => re.test(message))) return message.replace(/([^.])$/, "$1.");
  for (const [source, shown] of Object.entries(REWORDED)) {
    const m = new RegExp(`^${source}$`, "s").exec(message);
    if (m) return shown.replace(/\$(\d)|\{(\d)\}/g, (_, n, s) => (n ? m[n] : word(m[s])));
  }
  return null;
}
