/**
 * W-2475: every string of the paste list, in one place so a copy pass (B1149) can align it. Unit words are never
 * typed here: they come from the quantity (`formatQtySplit`, `unitWords`) or the unit's own label.
 */
export const PASTE_LIST_COPY = {
  button: "Paste list",
  needCustomer: "Choose a customer first to paste a list.",
  pricesLoading: "Loading this customer's prices…",
  pricesFailed: "Prices didn't load. Try again.",
  title: "Paste a list",
  description:
    "One item per line: a SKU or barcode, then the quantity. You can paste straight from a spreadsheet.",
  placeholder: "ACME-100, 3\nACME-200, 12",
  help: "A product's SKU adds full packs. Its single-unit code adds single units. Each row shows what will be added.",
  checking: (n: number) => `Checking ${n} ${n === 1 ? "code" : "codes"}…`,
  checkingUnit: "Checking unit…",
  usualUnit: (label: string) => `Usual unit: ${label}`,
  usualRows: (n: number) =>
    n === 1
      ? "1 row adds full packs of a product usually sold in another unit. Check it before you add."
      : `${n} rows add full packs of products usually sold in another unit. Check them before you add.`,
  // the stored code a row matched on (the record asks that each matched row names the field)
  matchedOn: (field: string) => `Matched on ${field}`,
  fieldSku: "SKU",
  fieldUnitSku: "unit SKU",
  fieldBarcode: "barcode",
  listedTwice: (parts: number[], sum: number) => `Listed twice: ${parts.join(" + ")} = ${sum}`,
  onOrder: "Already on this order: adds to that line",
  notAddedHeading: (n: number) => `Not added (${n})`,
  notFound: "No product with this code",
  archived: "This product is archived",
  ambiguous: "More than one product matches. Add it from search.",
  suggestion: (sku: string, name: string) => `No exact match. Did you mean ${sku} (${name})?`,
  noExactMatch: "No exact match.",
  family: "This is a product family. Use the SKU of one of its variants.",
  noQty: "Add a quantity after the code",
  badQty: "Quantity must be a whole number from 1 to 9,999",
  shape: "Use one code and one quantity per line",
  spreadsheetCode:
    "Your spreadsheet shortened this code (1.23E+11). Format the column as text and paste again.",
  sumTooBig: "These add up to more than 9,999. Split them into two lists.",
  lookupFailed: "Couldn't check this code.",
  unitsFailed: "Couldn't check this product's units.",
  tryAgain: "Try again",
  unitsLoadingRefused:
    "Units are still loading for this product on the order. Try again in a moment.",
  tooMany: "A list can have up to 200 rows. Paste the rest as a second list.",
  addLines: (n: number) => (n === 0 ? "Nothing to add" : `Add ${n} ${n === 1 ? "line" : "lines"}`),
  cancel: "Cancel",
  toastAdded: (n: number) => `Added ${n} ${n === 1 ? "line" : "lines"} from your list`,
  toastNotAdded: (n: number) => `${n} ${n === 1 ? "row" : "rows"} not added`,
} as const;
