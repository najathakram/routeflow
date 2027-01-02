import * as fs from "node:fs";
import * as path from "node:path";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import type { PrismaService } from "../prisma/prisma.service";
import { API_SRC_ROOT, codeOnly } from "../testing/source-scan";
import { INVOICE_STAFF_NOTE_MAX, SaveInvoiceNoteDto } from "./dto/save-invoice-note.dto";
import {
  INVOICE_STAFF_NOTE_READERS,
  INVOICE_STAFF_OMIT,
  seesStaffNote,
} from "./invoice-staff-note";

/**
 * W-3530 tripwire (the form of customer-identity-fields.pin.spec.ts). `Invoice.staffNote` is left out of every query,
 * so only code that names it can read it. Every such file is listed with a reason; a new one fails here until someone
 * has asked who sees what it reads.
 */
const NAMES_NOTE = /\bstaffNote\b/;
/** Raw SQL goes round the omit: a `*` column in a statement on "Invoice", or a whole-row JSON, would carry the note. */
const STAR =
  /(?:SELECT(?:\s+DISTINCT)?\s+|RETURNING\s+|,\s*)(?:"?\w+"?\.)?\*(?=\s*(?:,|;|`|'|\)|$|FROM\b))/
    .source;
const WHOLE_ROW = new RegExp(
  `${STAR}[^;\`]*"Invoice"|"Invoice"[^;\`]*${STAR}|row_to_json|(?:to_jsonb?|jsonb?_agg)\\(\\s*"?i(?:nv)?"?\\s*\\)`,
  "i",
);

/**
 * An order merge can leave a carried note in `OrderRevision.reason` (staff only). Every file that reads those rows:
 * the two that get the text, and the ones that name their columns without it.
 */
const READS_HISTORY =
  /\borderRevision\s*\.\s*find|\brevisions:\s*(?:true\b|\{|EDIT_REVISIONS\b)|"OrderRevision"/;
const REASON_READERS = [
  "orders/order-find-one.ts", // staff see it; a driver's copy is blanked, a customer never gets the history
  "orders/order-revisions.ts", // a later merge carries it on
];
const HISTORY_WITHOUT_REASON = [
  "inventory/b562-repair/d2-repair.ts",
  "invoices/draft-order-restrictions.ts",
  "invoices/nightly-checks.ts",
  "invoices/price-adjustment-ledger.ts",
  "orders/line-stock-proof.ts", // only whether a merge is in it (W-3505)
  "orders/order-sale-judgement.ts",
  "orders/order-ship-state.ts",
];

/** The papers, mails and pages that leave the business: none may name the column. */
const OUTGOING: Record<string, string[]> = {
  "invoice PDF": ["invoices/invoice-pdf.service.ts", "invoices/invoice-pdf-template.tsx"],
  "invoice email": ["email/email.service.ts"],
  reminder: ["invoices/invoice-reminder-email.ts"],
  receipt: ["documents/receipt.service.ts", "documents/receipt-model.ts"],
  statement: [
    "buyer/statement.service.ts",
    "buyer/statement-pdf.service.ts",
    "customers/customer-statement-email.ts",
    "customers/statement-view.ts",
  ],
  "buyer portal": ["buyer/buyer.controller.ts", "common/staff-only-fields.ts"],
  "duplicate, create, edit": ["invoices/invoices.service.ts"],
};

const files = (fs.readdirSync(API_SRC_ROOT, { recursive: true }) as string[])
  .map((f) => f.split(path.sep).join("/"))
  .filter((f) => /\.tsx?$/.test(f) && !/\.(spec|test)\.tsx?$/.test(f));
const code = (f: string) => codeOnly(fs.readFileSync(path.join(API_SRC_ROOT, f), "utf8"));

describe("the private invoice note: who can read it (W-3530)", () => {
  it("detector: finds the column, not a lookalike or a comment", () => {
    expect(NAMES_NOTE.test(codeOnly("select: { staffNote: true }"))).toBe(true);
    expect(
      NAMES_NOTE.test(codeOnly("const staffNoteHtml = 1; seesStaffNote(u); // staffNote")),
    ).toBe(false);
    for (const sql of [
      'SELECT i.* , 1 FROM "Invoice" i',
      'SELECT i.id, i.* FROM "Invoice" i',
      'SELECT c.id, i.* FROM "Customer" c JOIN "Invoice" i ON true',
      'UPDATE "Invoice" SET total = 0 RETURNING *',
      'UPDATE "Invoice" i SET total = 0 RETURNING i.*`',
    ])
      expect([sql, WHOLE_ROW.test(sql)]).toEqual([sql, true]);
    for (const sql of [
      'SELECT COUNT(*)::int AS "count" FROM "Invoice"',
      'SELECT i.id, i.total * 2 FROM "Invoice" i',
      'UPDATE "Invoice" SET total = 0 RETURNING id',
    ])
      expect([sql, WHOLE_ROW.test(sql)]).toEqual([sql, false]);
  });

  it("every file that names the note is listed with a reason, and every entry is real", () => {
    expect(files).toContain("invoices/invoices.service.ts"); // an empty scan must never report green
    const naming = files.filter((f) => NAMES_NOTE.test(code(f))).sort();
    expect(naming).toEqual(INVOICE_STAFF_NOTE_READERS.map((r) => r.file).sort());
    for (const r of INVOICE_STAFF_NOTE_READERS) expect(r.reason.length).toBeGreaterThan(10);
  });

  it.each(Object.entries(OUTGOING))("%s never names the note", (_door, doorFiles) => {
    for (const f of doorFiles) {
      expect(files).toContain(f);
      expect(NAMES_NOTE.test(code(f))).toBe(false);
    }
  });

  it("no raw query reads a whole Invoice row", () => {
    expect(files.filter((f) => WHOLE_ROW.test(code(f)))).toEqual([]);
  });

  it("only the listed files read the order history, and only two of them its text", () => {
    const reading = files.filter((f) => READS_HISTORY.test(code(f))).sort();
    expect(reading).toEqual([...REASON_READERS, ...HISTORY_WITHOUT_REASON].sort());
    for (const f of HISTORY_WITHOUT_REASON)
      for (const read of code(f)
        .split(/\borderRevision\s*\.\s*find|\brevisions:\s*(?=\{)/)
        .slice(1)) {
        const columns = /\bselect:\s*\{([^}]*)\}/.exec(read)?.[1];
        expect([f, columns]).toEqual([f, expect.stringMatching(/\w/)]);
        expect([f, columns]).toEqual([f, expect.not.stringMatching(/\breason\b/)]);
      }
  });

  it("the omit names exactly the note", () => {
    expect(INVOICE_STAFF_OMIT).toEqual({ invoice: { staffNote: true } });
  });

  it.each([
    [{ role: "OPERATOR" }, true],
    [{ role: "TENANT_ADMIN" }, true],
    [{ role: "SUPER_ADMIN" }, true],
    [{ role: "OPERATOR", type: "BUYER" }, false], // the buyer portal's pseudo-user
    [{ role: "DRIVER" }, false],
    [{ role: "CUSTOMER" }, false],
    [undefined, false],
  ])("%j sees the note: %s", (user, sees) => {
    expect(seesStaffNote(user as never)).toBe(sees);
  });
});

describe("the save body (W-3530)", () => {
  const read = (body: object) => {
    const dto = plainToInstance(SaveInvoiceNoteDto, body);
    return { dto, ok: validateSync(dto).length === 0 };
  };
  it("trims the note and leaves the expected text as it was read", () => {
    const { dto, ok } = read({ note: "  call Acme  ", expected: " old " });
    expect({ ok, note: dto.note, expected: dto.expected }).toEqual({
      ok: true,
      note: "call Acme",
      expected: " old ",
    });
  });
  it("accepts a long joined note, refuses one past the limit, and any length of expected text", () => {
    const long = "x".repeat(INVOICE_STAFF_NOTE_MAX);
    expect(read({ note: long }).ok).toBe(true);
    expect(read({ note: `${long}x` }).ok).toBe(false);
    expect(read({ note: "", expected: `${long}${long}` }).ok).toBe(true);
    expect(read({}).ok).toBe(false);
  });
});

/** Type pin (tsc is the judge): a plain read has no `staffNote`, a named one does. Never called. */
async function typesFollowTheOmit(db: PrismaService) {
  const plain = await db.invoice.findFirstOrThrow({ include: { items: true } });
  // @ts-expect-error the plain row has no staffNote
  void plain.staffNote;
  const named = await db.invoice.findFirstOrThrow({ select: { staffNote: true } });
  void named.staffNote;
}
void typesFollowTheOmit;
