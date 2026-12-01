/**
 * W-1486 PR-1 (R3): the invoice template's draft. Values are read from the two stores the list names; a change edits
 * only the draft; Save sends only the fields that differ, each to its own endpoint.
 */
import type { InvoiceTemplateSection } from "@routeflow/types";
import {
  editedFields,
  savedValues,
  switchChecked,
  switchStored,
  toPatchBodies,
} from "./invoice-template-draft";

const SECTIONS: InvoiceTemplateSection[] = [
  {
    id: "a",
    group: "lines",
    label: "A",
    help: "",
    control: { kind: "switch", field: "hideBarcodes", shownWhenAbsent: true },
  },
  {
    id: "b",
    group: "account",
    label: "B",
    help: "",
    control: { kind: "switch", field: "showAccountBalance", shownWhenAbsent: false },
  },
  {
    id: "n",
    group: "text",
    label: "N",
    help: "",
    control: { kind: "text", field: "invoiceNotes", max: 50, store: "settings" },
  },
  {
    id: "g",
    group: "lines",
    label: "G",
    help: "",
    control: { kind: "seed", field: "showCategorySections" },
  },
  { id: "l", group: "branding", label: "L", help: "", control: { kind: "locked" } },
  { id: "p", group: "text", label: "P", help: "", control: { kind: "pending", owner: "X" } },
];

describe("savedValues", () => {
  it("reads switches and seeds from /settings/invoice (absent = false) and texts from /settings (absent = '')", () => {
    expect(savedValues(SECTIONS, { defaultTerms: "Net 30", hideBarcodes: true }, {})).toEqual({
      hideBarcodes: true,
      showAccountBalance: false,
      invoiceNotes: "",
      showCategorySections: false,
    });
    expect(
      savedValues(SECTIONS, undefined, { invoiceNotes: "Thanks", invoiceTerms: "ignored" }),
    ).toEqual({
      hideBarcodes: false,
      showAccountBalance: false,
      invoiceNotes: "Thanks",
      showCategorySections: false,
    });
  });
});

describe("switchChecked / switchStored", () => {
  it("a hide* box is checked when the key is off; a show* box when it is on", () => {
    const hide = { shownWhenAbsent: true };
    const show = { shownWhenAbsent: false };
    expect([switchChecked(hide, false), switchChecked(hide, true)]).toEqual([true, false]);
    expect([switchChecked(show, false), switchChecked(show, true)]).toEqual([false, true]);
    expect([switchStored(hide, false), switchStored(show, true)]).toEqual([true, true]);
  });
});

describe("toPatchBodies", () => {
  const saved = savedValues(SECTIONS, { defaultTerms: "Net 30" }, { invoiceNotes: "Thanks" });

  it("nothing edited sends nothing", () => {
    expect(toPatchBodies(SECTIONS, saved, {})).toEqual({});
    expect(editedFields(saved, {})).toEqual([]);
  });

  it("sends only the fields that differ, each to its own store [everything: 4 fields]", () => {
    const edits = { hideBarcodes: true, invoiceNotes: "Thanks", showAccountBalance: false };
    expect(toPatchBodies(SECTIONS, saved, edits)).toEqual({ invoice: { hideBarcodes: true } });
    expect(editedFields(saved, edits)).toEqual(["hideBarcodes"]);
  });

  it("a text goes to /settings and a seed to /settings/invoice", () => {
    expect(
      toPatchBodies(SECTIONS, saved, { invoiceNotes: "", showCategorySections: true }),
    ).toEqual({ invoice: { showCategorySections: true }, settings: { invoiceNotes: "" } });
  });

  it("a field no list row names is never sent", () => {
    expect(toPatchBodies(SECTIONS, saved, { depositCollectAtOrder: true })).toEqual({});
  });
});
