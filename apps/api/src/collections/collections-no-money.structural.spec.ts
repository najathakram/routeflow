import * as fs from "fs";
import * as path from "path";

/** W-2355 (F-U3 kept): the stored answers are staff flags. They never write a payment or an invoice and never mark an invoice to collect. */
describe("answer and bringBack never touch money", () => {
  const src = fs.readFileSync(path.join(__dirname, "follow-up.service.ts"), "utf8");
  const body = (name: string): string => {
    const start = src.indexOf(`async ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("\n  /**", start);
    return src.slice(start, next === -1 ? undefined : next);
  };

  it.each(["answer", "bringBack"])(
    "%s never writes Invoice or InvoicePayment and never calls markToCollect",
    (name) => {
      const code = body(name);
      expect(code).not.toMatch(/\.invoice\.(create|update|upsert|delete)/);
      expect(code).not.toMatch(/invoicePayment/i);
      expect(code).not.toMatch(/markToCollect/);
    },
  );
});
