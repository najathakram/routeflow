/**
 * W-1503 K2a: the till, the stop, the buyer settle and the import reach the door through their own services. Each
 * names its recorder at the call that matters, read here from the source (the services are too large to build for a
 * unit test). The stop path's stamped values are proven end to end by delivery-payment-writer.db.spec.ts; the door itself
 * by payment-row-writer.spec.ts.
 */
import * as fs from "fs";
import * as path from "path";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("each surface names its recorder (K2a)", () => {
  it("counter tender and pickup tender pass COUNTER with the signed-in user", () => {
    for (const f of [
      "orders/counter-sale/counter-sale.service.ts",
      "orders/counter-sale/pickup-complete.service.ts",
    ]) {
      expect(read(f)).toContain('by: recorderOf(user, "COUNTER")');
    }
  });

  it("stop completion passes the STOP recorder; the buyer approval and the card settle pass BUYER_ONLINE", () => {
    expect(read("routes/routes.service.ts")).toContain('recorderOf(user, "STOP")');
    const pr = read("payment-requests/payment-requests.service.ts");
    expect(pr).toContain('"BUYER_APPROVAL"');
    expect(pr).toContain("impersonatedBy: decidedBy.impersonatedBy");
    expect(pr).toContain("by: BUYER_CARD_RECORDER");
  });

  it("the import controller passes IMPORT; automatic credit applications pass SYSTEM", () => {
    expect(read("import/import.controller.ts")).toContain('recorderOf(user, "IMPORT")');
    for (const f of [
      "invoices/invoice-send-snapshot.ts",
      "orders/orders.service.ts",
      "returns/returns.service.ts",
      "returns/inline-returns.service.ts",
    ]) {
      expect(read(f)).toContain("SYSTEM_RECORDER");
    }
  });
});
