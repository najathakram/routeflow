import { readFileSync } from "fs";
import { join } from "path";
import {
  heldNotesText,
  invoiceNotesField,
  invoiceNotesSeedStep,
  runInvoiceNotesSeed,
  seededInvoiceNotes,
} from "../lib/invoice-notes";

/**
 * C-5 (invoice parity gap audit): the mobile New-invoice screen had no customer notes at all. Web
 * (`apps/web/app/(dashboard)/invoices/new/page.tsx`) seeds them once from the business default
 * (`GET /settings` `invoiceNotes`) and sends `notes: notes.trim() || undefined` on both the standalone
 * create (`POST /invoices`) and the sale (`POST /orders/sell`). Mobile now does the same.
 */
describe("C-5: customer notes on a new mobile invoice", () => {
  it("PIN-C5-seed: an empty field takes the business default once it arrives", () => {
    expect(seededInvoiceNotes("", "Thank you for your business.")).toBe(
      "Thank you for your business.",
    );
  });

  it("PIN-C5-seed-keeps-edits: a field the operator already typed in is never overwritten", () => {
    expect(seededInvoiceNotes("Leave at the back door", "Thank you for your business.")).toBeNull();
  });

  it("PIN-C5-seed-none: no business default, no seed", () => {
    expect(seededInvoiceNotes("", undefined)).toBeNull();
    expect(seededInvoiceNotes("", null)).toBeNull();
    expect(seededInvoiceNotes("", "")).toBeNull();
  });

  it("PIN-C5-wire: typed notes go out trimmed; a field nobody touched sends no key (the server keeps its default)", () => {
    expect(invoiceNotesField("  Leave at the back door \n", true)).toEqual({
      notes: "Leave at the back door",
    });
    // never held text: no key, so a sale still gets its "Order #N" and an invoice its business default
    expect(invoiceNotesField("   ", false)).toEqual({});
    expect(invoiceNotesField("", false)).toEqual({});
  });

  // B1579 on mobile (R-1691): a seeded or typed field that is then cleared sends "" so the deleted default stays deleted.
  describe("PIN-C5-clear: a cleared field sends an explicit empty value, as web does (clearableTextField)", () => {
    it("seeded from the business default, then cleared: notes is the empty string", () => {
      const held = heldNotesText(false, "Thank you for your business."); // the seed
      expect(held).toBe(true);
      expect(invoiceNotesField("", held)).toEqual({ notes: "" });
      expect(invoiceNotesField("   ", held)).toEqual({ notes: "" });
    });

    it("typed, then cleared: notes is the empty string", () => {
      const held = heldNotesText(heldNotesText(false, ""), "Leave at the back door");
      expect(invoiceNotesField("", held)).toEqual({ notes: "" });
    });

    it("blank input alone never marks the field as held", () => {
      expect(heldNotesText(false, "")).toBe(false);
      expect(heldNotesText(false, "  \n")).toBe(false);
      expect(invoiceNotesField("", heldNotesText(false, ""))).toEqual({});
    });

    it("once held, always held: clearing does not forget that the field had text", () => {
      expect(heldNotesText(true, "")).toBe(true);
    });

    it("the wire value is the shared helper's (@routeflow/types), not a local copy", () => {
      const src = readFileSync(join(__dirname, "..", "lib", "invoice-notes.ts"), "utf8");
      expect(src).toMatch(
        /import \{ clearableTextField \} from "@routeflow\/types\/api\/invoice-text-field"/,
      );
      expect(src).toContain("clearableTextField(notes, heldText)");
    });
  });

  it("PIN-C5-latch: only a real settings response uses up the one seed, never a failed fetch", () => {
    // useBusinessSettings turns a failed GET /settings into {}: no invoiceNotes key, no latch.
    expect(invoiceNotesSeedStep("", {})).toEqual({ latch: false, seed: null });
    expect(invoiceNotesSeedStep("", undefined)).toEqual({ latch: false, seed: null });
    // The server always sends the key (an empty string when the business has none).
    expect(invoiceNotesSeedStep("", { invoiceNotes: "" })).toEqual({ latch: true, seed: null });
    expect(invoiceNotesSeedStep("", { invoiceNotes: "Thanks" })).toEqual({
      latch: true,
      seed: "Thanks",
    });
    expect(invoiceNotesSeedStep("typed", { invoiceNotes: "Thanks" })).toEqual({
      latch: true,
      seed: null,
    });
  });

  describe("PIN-C5-effect: the screen's seed effect over a run of settings values", () => {
    function run(settingsSeq: ({ invoiceNotes?: string | null } | undefined)[], typed = "") {
      const ref = { current: false };
      let notes = typed;
      const sets: string[] = [];
      for (const s of settingsSeq) {
        runInvoiceNotesSeed(ref, notes, s, (v) => {
          notes = v;
          sets.push(v);
        });
      }
      return { notes, sets, latched: ref.current };
    }

    it("loading, then the settings: seeds the business default once", () => {
      expect(run([undefined, { invoiceNotes: "Thanks" }])).toEqual({
        notes: "Thanks",
        sets: ["Thanks"],
        latched: true,
      });
    });

    it("a failed fetch, then a refetch that works: still seeds (the failure did not latch)", () => {
      expect(run([undefined, {}, { invoiceNotes: "Thanks" }])).toEqual({
        notes: "Thanks",
        sets: ["Thanks"],
        latched: true,
      });
    });

    it("seeds only once: a later settings change never re-seeds or overwrites", () => {
      expect(run([{ invoiceNotes: "Thanks" }, { invoiceNotes: "New default" }])).toEqual({
        notes: "Thanks",
        sets: ["Thanks"],
        latched: true,
      });
    });

    it("a business with no default latches without touching the field", () => {
      expect(run([{ invoiceNotes: "" }, { invoiceNotes: "Later default" }])).toEqual({
        notes: "",
        sets: [],
        latched: true,
      });
    });

    it("what the operator typed before the settings arrived is kept", () => {
      expect(run([undefined, { invoiceNotes: "Thanks" }], "Leave at the back door")).toEqual({
        notes: "Leave at the back door",
        sets: [],
        latched: true,
      });
    });

    it("a default longer than 2000 characters seeds whole (no cap, as on web)", () => {
      const long = "x".repeat(2500);
      expect(run([{ invoiceNotes: long }]).notes).toHaveLength(2500);
    });
  });

  it("PIN-C5-paths: both creates carry the notes, the effect runs the helper, the field has no cap", () => {
    const src = readFileSync(
      join(__dirname, "..", "app", "(operator)", "(tabs)", "invoices", "new.tsx"),
      "utf8",
    );
    expect(
      src.match(/\.\.\.invoiceNotesField\(notes, heldNotesRef\.current\)/g) ?? [],
    ).toHaveLength(2);
    // The seed effect and the typed field both go through the setter that records "held text" (B1579).
    expect(src).toMatch(/runInvoiceNotesSeed\(didSeedNotesRef, notes, settings, setNotesText\)/);
    expect(src).toMatch(/heldNotesRef\.current = heldNotesText\(heldNotesRef\.current, v\)/);
    expect(src).toContain("onChangeNotes: setNotesText");
    // PIN-C5-no-cap: no maxLength on the notes field, as on web (the invoice notes have no cap).
    const field = src.slice(
      src.indexOf('testID="invoice-notes"') - 400,
      src.indexOf('testID="invoice-notes"'),
    );
    expect(field).toContain("onChangeText={d.onChangeNotes}");
    expect(field).not.toMatch(/maxLength/);
  });
});
