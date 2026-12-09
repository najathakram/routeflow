/**
 * W-1486 T2 (R2, R4): the web editor's section list (`INVOICE_TEMPLATE_SECTIONS`, packages/types/api/invoice-template.ts)
 * and the api agree, so no switch exists on one side only.
 * - Every `switch` field is a key of `INVOICE_LAYOUT_KEYS` (the one reader) and the reverse, compared as two lists.
 * - Every field the editor sends to `PATCH /settings/invoice` is a validated property of `UpdateInvoiceSettingsDto`
 *   (the global ValidationPipe whitelists, so an undecorated field would be dropped silently).
 * - Every text the editor sends to `PATCH /settings` is read by `GET /settings` and written by `PATCH /settings`.
 * - `locked`, `link` and `pending` rows carry no field; ids are unique; every row's group exists.
 * This is the one api spec that value-imports @routeflow/types (as enum-parity.spec.ts does): it runs in Jest, never in dist.
 */
import * as fs from "fs";
import * as path from "path";
import { getMetadataStorage } from "class-validator";
import type { InvoiceTemplateSection } from "@routeflow/types";
import {
  INVOICE_FOOTER_TEXT_MAX,
  INVOICE_LAYOUT_KEYS,
  INVOICE_TEXT_KEYS,
  LINE_GROUPING_SEED_KEY,
} from "./invoice-layout";
import { UpdateInvoiceSettingsDto } from "../system-config/dto/update-invoice-settings.dto";

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const shared = require("@routeflow/types") as {
  INVOICE_TEMPLATE_SECTIONS?: readonly InvoiceTemplateSection[];
  INVOICE_TEMPLATE_GROUPS?: readonly { id: string }[];
};
const SECTIONS = shared.INVOICE_TEMPLATE_SECTIONS ?? [];
const GROUPS = (shared.INVOICE_TEMPLATE_GROUPS ?? []).map((g) => g.id);

const fieldsOf = (kind: string, store?: string) =>
  SECTIONS.flatMap((s) => {
    const c = s.control as { kind: string; field?: string; store?: string };
    return c.kind === kind && (store === undefined || c.store === store) && c.field
      ? [c.field]
      : [];
  });

const sorted = (xs: readonly string[]) => [...xs].sort();

describe("W-1486 T2: the invoice template list and the api agree", () => {
  it("the list exists and names at least the six layout switches [no list: 0]", () => {
    expect(fieldsOf("switch").length).toBeGreaterThanOrEqual(6);
  });

  it("the list's switch fields are exactly the keys of INVOICE_LAYOUT_KEYS", () => {
    expect(sorted(fieldsOf("switch"))).toEqual(sorted(Object.keys(INVOICE_LAYOUT_KEYS)));
  });

  it("no seed field is a layout switch (a seed is frozen on the invoice when it is created)", () => {
    const layout = new Set(Object.keys(INVOICE_LAYOUT_KEYS));
    expect(fieldsOf("seed").filter((f) => layout.has(f))).toEqual([]);
    // Today the only seed key is row 20's, still unwritable (no editor row flips it yet).
    expect(LINE_GROUPING_SEED_KEY).toBe("invoice.showCategorySections");
  });

  it("the list's invoice-store texts are exactly the keys of INVOICE_TEXT_KEYS, with the footer limit pinned equal", () => {
    expect(sorted(fieldsOf("text", "invoice"))).toEqual(sorted(Object.keys(INVOICE_TEXT_KEYS)));
    const footer = SECTIONS.find((s) => s.id === "footerText")?.control as { max?: number };
    expect(footer?.max).toBe(INVOICE_FOOTER_TEXT_MAX);
  });

  it("every field sent to PATCH /settings/invoice is a validated property of UpdateInvoiceSettingsDto", () => {
    const validated = new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(UpdateInvoiceSettingsDto, "", true, false)
        .map((m) => m.propertyName),
    );
    const sent = [...fieldsOf("switch"), ...fieldsOf("seed"), ...fieldsOf("text", "invoice")];
    expect(sent.filter((f) => !validated.has(f))).toEqual([]);
  });

  it("every text sent to PATCH /settings is read by GET /settings and written by PATCH /settings", () => {
    const controller = fs.readFileSync(
      path.join(__dirname, "../system-config/settings.controller.ts"),
      "utf8",
    );
    const texts = fieldsOf("text", "settings");
    expect(texts.length).toBeGreaterThan(0);
    for (const f of texts) {
      const read = new RegExp(`config\\??\\.${f}\\b`).test(controller);
      expect({ f, read }).toEqual({ f, read: true });
      expect({ f, written: controller.includes(`configUpdate.${f} =`) }).toEqual({
        f,
        written: true,
      });
    }
  });

  it("locked, link and pending rows carry no field; ids are unique; every group exists", () => {
    for (const s of SECTIONS) {
      const c = s.control as { kind: string; field?: string };
      if (c.kind === "locked" || c.kind === "link" || c.kind === "pending") {
        expect({ id: s.id, field: c.field }).toEqual({ id: s.id, field: undefined });
      }
      expect(GROUPS).toContain(s.group);
    }
    const ids = SECTIONS.map((s) => s.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it("every switch's shown-when-absent matches its key's prefix (hide* shown, show* not)", () => {
    for (const s of SECTIONS) {
      const c = s.control as { kind: string; field?: string; shownWhenAbsent?: boolean };
      if (c.kind !== "switch") continue;
      expect({ field: c.field, shownWhenAbsent: c.shownWhenAbsent }).toEqual({
        field: c.field,
        shownWhenAbsent: c.field!.startsWith("hide"),
      });
    }
  });
});
