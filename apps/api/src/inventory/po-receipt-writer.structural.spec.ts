import * as fs from "fs";
import * as path from "path";

/**
 * W-1482 PR A guards. The receipt row has ONE write site (po-receipt-writer.ts); the receive writes the receipt before it
 * posts any movement (each movement carries receiptLineId); and the receipt writer never imports the charge writer (L-340,
 * the lock order: a charge is its own request).
 */
const API_SRC = path.resolve(__dirname, "..");
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (["node_modules", "__mocks__", "dist"].includes(e.name)) continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(e.name) && !/\.(spec|test)\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("po receipt writer sites", () => {
  it("only po-receipt-writer.ts creates a PurchaseOrderReceipt or its lines", () => {
    const offenders = walk(API_SRC)
      .filter((f) =>
        /purchaseOrderReceipt(Line)?\s*\.\s*(create|createMany)\s*\(/.test(
          strip(fs.readFileSync(f, "utf8")),
        ),
      )
      .map((f) => path.relative(API_SRC, f).split(path.sep).join("/"));
    expect(offenders).toEqual(["inventory/po-receipt-writer.ts"]);
  });

  it("receivePurchaseOrder writes the receipt before it posts a movement, and passes the line id", () => {
    const src = strip(
      fs.readFileSync(path.join(API_SRC, "inventory", "inventory.service.ts"), "utf8"),
    );
    const body = src.slice(
      src.indexOf("async receivePurchaseOrder"),
      src.indexOf("private async receiveResolveError"),
    );
    expect(body.indexOf("writeReceipt(")).toBeGreaterThan(-1);
    expect(body.indexOf("writeReceipt(")).toBeLessThan(body.indexOf("postPoReceipt("));
    expect(body).toMatch(/receiptLineId/);
  });

  it("the receipt writer imports nothing from the charge writer", () => {
    const src = fs.readFileSync(path.join(API_SRC, "inventory", "po-receipt-writer.ts"), "utf8");
    expect(src).not.toMatch(/po-charge-writer/);
  });

  it("W-1482 B: the receive posts accepted, and re-apply reads accepted (not qtyReceived alone)", () => {
    const src = strip(
      fs.readFileSync(path.join(API_SRC, "inventory", "inventory.service.ts"), "utf8"),
    );
    const recv = src.slice(
      src.indexOf("async receivePurchaseOrder"),
      src.indexOf("private async receiveResolveError"),
    );
    expect(recv).toContain("acceptedQty(actualQty, damaged)");
    const rev = src.slice(
      src.indexOf("private async reversePoReceipts"),
      src.indexOf("private async reversePoReceipts") + 9000,
    );
    expect(rev).toContain("acceptedQty(i.qtyReceived, damaged.get(i.id))");
    const edit = src.slice(src.indexOf("async updatePurchaseOrder"));
    expect(edit).toContain("need = l.accepted");
    expect(edit).not.toContain("need = l.qtyReceived");
  });

  it("W-1482 B: the receipts history compares posted stock with accepted, not raw qtyReceived", () => {
    const src = strip(
      fs.readFileSync(path.join(API_SRC, "inventory", "inventory.service.ts"), "utf8"),
    );
    const view = src.slice(
      src.indexOf("async getPurchaseOrder"),
      src.indexOf("async getPurchaseOrder") + 6000,
    );
    expect(view).toContain("damagedByItem(");
    expect(view).toContain("acceptedQty(i.qtyReceived, damagedOf.get(i.id))");
    expect(view).not.toContain("Number(i.qtyReceived)");
  });
});
