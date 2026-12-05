import { resolveInvoiceCc } from "./invoice-cc-send";

/**
 * IF-8b (PR 27): which addresses ride on CC of ONE invoice email. The business's list (`invoice.ccRecipients`) goes on a
 * staff send; an automatic send carries it only when `invoice.ccAutomaticSends` is on. Staff may drop addresses for
 * this one send (never the saved list). The customer's own address is never on its own CC. A failed read of the list
 * is an empty list: the customer's email always goes.
 */
describe("resolveInvoiceCc (IF-8b)", () => {
  const LIST = JSON.stringify(["owner@shop.com", "books@shop.com"]);
  const svcWith = (stored: Record<string, string>) => ({
    get: jest.fn(async (k: string) => stored[k] ?? null),
  });

  it("a staff send carries the whole list", async () => {
    const svc = svcWith({ "invoice.ccRecipients": LIST });
    expect(await resolveInvoiceCc(svc, { staffSend: true, to: "buyer@acme.test" })).toEqual([
      "owner@shop.com",
      "books@shop.com",
    ]);
  });

  it("no list saved: no cc, and a staff send reads nothing else", async () => {
    const svc = svcWith({});
    expect(await resolveInvoiceCc(svc, { staffSend: true, to: "buyer@acme.test" })).toEqual([]);
  });

  it("staff remove one address in the dialog: that send carries the other, the saved list is untouched", async () => {
    const svc = svcWith({ "invoice.ccRecipients": LIST });
    const cc = await resolveInvoiceCc(svc, {
      staffSend: true,
      remove: ["BOOKS@shop.com"],
      to: "buyer@acme.test",
    });
    expect(cc).toEqual(["owner@shop.com"]);
    expect(svc.get).not.toHaveBeenCalledWith(expect.stringMatching(/set/i));
  });

  it("staff remove every address: no cc", async () => {
    const svc = svcWith({ "invoice.ccRecipients": LIST });
    expect(
      await resolveInvoiceCc(svc, {
        staffSend: true,
        remove: ["owner@shop.com", "books@shop.com"],
        to: "buyer@acme.test",
      }),
    ).toEqual([]);
  });

  it("a list address equal to the customer's address is dropped (case does not matter)", async () => {
    const svc = svcWith({
      "invoice.ccRecipients": JSON.stringify(["Buyer@Acme.test", "b@shop.com"]),
    });
    expect(await resolveInvoiceCc(svc, { staffSend: true, to: "buyer@acme.test" })).toEqual([
      "b@shop.com",
    ]);
  });

  it("an automatic send with ccAutomaticSends off carries no cc", async () => {
    const svc = svcWith({ "invoice.ccRecipients": LIST });
    expect(await resolveInvoiceCc(svc, { staffSend: false, to: "buyer@acme.test" })).toEqual([]);
    const off = svcWith({ "invoice.ccRecipients": LIST, "invoice.ccAutomaticSends": "false" });
    expect(await resolveInvoiceCc(off, { staffSend: false, to: "buyer@acme.test" })).toEqual([]);
  });

  it("an automatic send with ccAutomaticSends on carries the list", async () => {
    const svc = svcWith({ "invoice.ccRecipients": LIST, "invoice.ccAutomaticSends": "true" });
    expect(await resolveInvoiceCc(svc, { staffSend: false, to: "buyer@acme.test" })).toEqual([
      "owner@shop.com",
      "books@shop.com",
    ]);
  });

  it("only the exact text true turns automatic sends on", async () => {
    for (const v of ["TRUE", "1", "yes", " true"]) {
      const svc = svcWith({ "invoice.ccRecipients": LIST, "invoice.ccAutomaticSends": v });
      expect(await resolveInvoiceCc(svc, { staffSend: false, to: "buyer@acme.test" })).toEqual([]);
    }
  });

  it("the removal list means nothing on an automatic send (there is no dialog)", async () => {
    const svc = svcWith({ "invoice.ccRecipients": LIST, "invoice.ccAutomaticSends": "true" });
    expect(
      await resolveInvoiceCc(svc, {
        staffSend: false,
        remove: ["owner@shop.com"],
        to: "buyer@acme.test",
      }),
    ).toHaveLength(2);
  });

  it("a read that throws is an empty list: the customer's email still goes", async () => {
    const svc = { get: jest.fn().mockRejectedValue(new Error("db down")) };
    expect(await resolveInvoiceCc(svc, { staffSend: true, to: "buyer@acme.test" })).toEqual([]);
  });

  it("a stored entry that is no longer one plain address is left off", async () => {
    const svc = svcWith({
      "invoice.ccRecipients": JSON.stringify(["ok@shop.com", "bad", "x@imported.local"]),
    });
    expect(await resolveInvoiceCc(svc, { staffSend: true, to: "buyer@acme.test" })).toEqual([
      "ok@shop.com",
    ]);
  });
});

describe("resolveInvoiceCc: the customer on file (R-1766)", () => {
  it("staff typed another To: the address on file is dropped too, case aside", async () => {
    const svc = {
      get: jest.fn(async (k: string) =>
        k === "invoice.ccRecipients" ? JSON.stringify(["Buyer@Acme.test", "books@shop.com"]) : null,
      ),
    };
    expect(
      await resolveInvoiceCc(svc, {
        staffSend: true,
        to: "other@elsewhere.test",
        also: "buyer@acme.test",
      }),
    ).toEqual(["books@shop.com"]);
  });
});
