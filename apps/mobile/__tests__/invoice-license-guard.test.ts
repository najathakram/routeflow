/**
 * C-1 PR 1b (mobile composer): a create the server refuses with 409 REGULATED_AUTH_REQUIRED opens the license guard;
 * a user who cannot add a license or take responsibility gets the read-only guard (Remove items / Cancel only); the
 * words on the composer say "invoice", never "order"; "Remove items" drops only the lines in the blocked categories.
 */
import {
  invoiceLicenseGuardFor,
  licenseGuardCopy,
  removeBlockedItems,
} from "../lib/invoice-license-guard";

const refusal = (cats = [{ id: "t1", name: "Tobacco" }]) => ({
  response: {
    status: 409,
    data: {
      code: "REGULATED_AUTH_REQUIRED",
      blockedCategories: cats.map((c) => ({
        trackedCategoryId: c.id,
        categoryName: c.name,
        reason: "NO_AUTH",
      })),
    },
  },
});

describe("invoiceLicenseGuardFor (M2)", () => {
  it("a create refused with REGULATED_AUTH_REQUIRED gives the guard state with the blocked categories", () => {
    expect(invoiceLicenseGuardFor(refusal(), { canManage: true })).toEqual({
      blocked: [{ trackedCategoryId: "t1", categoryName: "Tobacco", reason: "NO_AUTH" }],
      readOnly: false,
    });
  });

  it("a driver (cannot add a license or take responsibility) gets read-only, with the Remove exit kept", () => {
    const state = invoiceLicenseGuardFor(refusal(), { canManage: false });
    expect(state?.readOnly).toBe(true);
    const copy = licenseGuardCopy({ blocked: state!.blocked, document: "invoice" });
    expect(copy.remove.label).toBe("Remove Tobacco items");
  });

  it("is null for any other error and for a refusal with no categories (a plain message instead)", () => {
    expect(
      invoiceLicenseGuardFor({ response: { status: 500, data: {} } }, { canManage: true }),
    ).toBeNull();
    expect(invoiceLicenseGuardFor(new Error("boom"), { canManage: true })).toBeNull();
    expect(invoiceLicenseGuardFor(refusal([]), { canManage: true })).toBeNull();
  });
});

describe("licenseGuardCopy (M3)", () => {
  const blocked = [
    { trackedCategoryId: "t1", categoryName: "Tobacco", reason: "NO_AUTH" as const },
  ];

  it("on the composer the remove exit says invoice, not order", () => {
    const copy = licenseGuardCopy({ blocked, document: "invoice" });
    expect(copy.remove.sub).toBe("Take the blocked items off this invoice");
    expect(copy.remove.label).toBe("Remove Tobacco items");
    const order = licenseGuardCopy({ blocked, document: "order" });
    expect(order.remove.sub).toBe("Take the blocked items off this order");
  });

  it("uses the plain words: License needed, no section sign anywhere", () => {
    const copy = licenseGuardCopy({ blocked, customerName: "Acme Co", document: "invoice" });
    expect(copy.title).toBe("License needed");
    expect(copy.body).toBe("Acme Co has no license on file for Tobacco.");
    expect(copy.add.label).toBe("Add the license");
    expect(copy.sell.label).toBe("Sell and take responsibility");
    expect(JSON.stringify(copy)).not.toContain("§");
    expect(copy.confirmButton).toBe("Confirm and save");
  });

  it("an expired license says so, and the read-only note points at the office", () => {
    const copy = licenseGuardCopy({
      blocked: [{ trackedCategoryId: "t1", categoryName: "Tobacco", reason: "EXPIRED" }],
      customerName: "Acme Co",
      document: "invoice",
    });
    expect(copy.body).toBe("Acme Co's Tobacco license has expired.");
    expect(copy.readOnlyNote).toBe(
      "Only an office user can add a license or take responsibility. Remove the Tobacco items, or ask the office.",
    );
  });

  it("the responsibility step: 24 hours for this customer when there is no order id, none with one", () => {
    const base = { blocked, customerName: "Acme Co", document: "invoice" as const };
    expect(licenseGuardCopy(base).responsibility).toBe(
      "You're taking responsibility for this sale. Your name, the reason and the time are kept with the invoice. This covers every Tobacco sale to Acme Co for the next 24 hours.",
    );
    expect(licenseGuardCopy({ ...base, orderId: "o1" }).responsibility).toBe(
      "You're taking responsibility for this sale. Your name, the reason and the time are kept with the invoice.",
    );
  });

  it("falls back to 'This customer' when no name is known", () => {
    expect(licenseGuardCopy({ blocked, document: "order" }).body).toBe(
      "This customer has no license on file for Tobacco.",
    );
  });
});

describe("removeBlockedItems (Remove items exit)", () => {
  it("drops only the lines whose product is in a blocked category and keeps the rest", () => {
    const items = { a: { qty: 1 }, b: { qty: 2 }, c: { qty: 3 }, d: { qty: 4 } };
    const cat: Record<string, string | null | undefined> = { a: "t1", b: null, c: "t2" };
    expect(removeBlockedItems(items, ["t1", "t2"], (id) => cat[id])).toEqual({
      b: { qty: 2 },
      d: { qty: 4 },
    });
  });
});
