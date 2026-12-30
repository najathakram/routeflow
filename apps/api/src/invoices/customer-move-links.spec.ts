import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { CUSTOMER_MOVE_LINKS } from "./customer-move-links";

/** W-3620 L1: a new table on a sale can't be forgotten. It gets an entry: it moves, it stays, or it refuses and names its PR. */
const SCHEMA = join(__dirname, "../../prisma/schema");
const linked = readdirSync(SCHEMA)
  .filter((f) => f.endsWith(".prisma"))
  .flatMap((f) => [
    ...readFileSync(join(SCHEMA, f), "utf8").matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm),
  ])
  .filter(([, , body]) => /^\s+(customerId|orderId|invoiceId)\s/m.test(body))
  .map(([, name]) => name)
  .sort();

it("every table with a customer, an order or an invoice is on the list, and nothing else is", () => {
  expect(linked).toContain("Invoice"); // the reader really reads the schema
  expect(Object.keys(CUSTOMER_MOVE_LINKS).sort()).toEqual(linked);
});
