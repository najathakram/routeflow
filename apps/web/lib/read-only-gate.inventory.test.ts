import * as fs from "fs";
import * as path from "path";

/**
 * SA-733r6 (B4) INVENTORY pin: while a workspace is read-only the controls that WRITE stay visible but disabled with
 * the shared line (lib/read-only-gate.tsx: WriteButton / WriteLink / ReadOnlyHint). This scan reads the app source and
 * lists every control-like JSX element whose label looks like a create / record-payment action. Each must be a
 * `WriteButton` / `WriteLink`, or appear in the explicit, reviewed EXEMPT list below with a reason. A NEW ungated
 * control therefore fails CI instead of silently shipping enabled in read-only.
 *
 * Menu items given as data (`label: "Mark cleared"`) are checked the same way: the item object must read the gate
 * (`readOnly`) within its own few lines.
 */
const WEB = path.resolve(__dirname, "..");
const LABEL =
  /Record payment|Create (Order|Invoice|Estimate)|New (Order|Invoice|Estimate|sale|Product|Customer)|Add User|Add customer(?! rate)|Void invoice|Mark (cleared|bounced)|Apply advance|Write off/i;
/** Elements that are controls (headings, paragraphs and spans that merely mention a label are not). */
const CONTROL_TAGS = new Set(["Button", "button", "Link", "a", "WriteButton", "WriteLink"]);
const GATED_TAGS = new Set(["WriteButton", "WriteLink"]);

/** file (posix, from apps/web) -> the exact label texts reviewed as intentionally NOT gated, with why. */
const EXEMPT: Record<string, { labels: string[]; why: string }> = {
  "app/(dashboard)/orders/_components/NewOrderButton.tsx": {
    labels: ["New order"],
    why: "the menu trigger: Radix needs a ref under `Trigger asChild` and WriteButton doesn't forward one (SA-940 A-1.4). It reads useReadOnlyGate itself: disabled, with the hint id and the line, and the menu can't open while read-only; the other two answers are WriteButtons",
  },
  "app/(dashboard)/invoices/[id]/page.tsx": {
    labels: ["Record payment", "Write off"],
    why: "(1) the record-payment and write-off MODALS' own submits: they open only from gated triggers and the server refuses the write; (2) the read-only twin of the Record payment trigger, a deliberately disabled button",
  },
  "app/(dashboard)/invoices/[id]/_components/RecordPaymentModal.tsx": {
    labels: ["Record payment"],
    why: "the record-payment MODAL's own submit: it opens only from the gated trigger on the invoice page; the server refuses the write",
  },
  "app/(dashboard)/vendor-bills/[id]/page.tsx": {
    labels: ["Record payment"],
    why: "the record-payment MODAL's own submit: it opens only from the gated triggers in this file; the server refuses the write",
  },
  "components/RecordSupplierPaymentModal.tsx": {
    labels: ["Record payment"],
    why: "the supplier payment MODAL's own submit: mounted only from the gated Record payment trigger; the server refuses the write",
  },
  "app/(dashboard)/orders/_components/CounterSaleScreen.tsx": {
    labels: ["Discard and start a new sale"],
    why: "a local reset of a corrupt held cart: it writes nothing; the next sale's Charge is itself gated",
  },
  "app/buyer/portal/[seller]/cart/page.tsx": {
    labels: ["Create new order instead"],
    why: "buyer side, a local toggle (forceNew); the buyer's Place Order is disabled while the seller is read-only and the seller guard refuses the write",
  },
  "components/DraftDock.tsx": {
    labels: ["Start a new order instead"],
    why: "navigates to the new-order builder, whose Create Order / Save as Draft are gated; it writes nothing itself",
  },
  "components/import/ImportQuestions.tsx": {
    labels: ["Add all as new customers"],
    why: 'it only ticks the answers on the page and writes nothing; "Finish import" sends them, and the server refuses the write while read-only',
  },
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".next" || e.name === "e2e") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name)) out.push(full);
  }
  return out;
}
const rel = (f: string) => path.relative(WEB, f).split(path.sep).join("/");

interface Hit {
  file: string;
  label: string;
  tag: string;
  line: number;
}

function scan(): { jsx: Hit[]; data: Hit[] } {
  const jsx: Hit[] = [];
  const data: Hit[] = [];
  for (const f of [...walk(path.join(WEB, "app")), ...walk(path.join(WEB, "components"))]) {
    const text = fs.readFileSync(f, "utf8");
    // JSX text directly inside a control: >  label  </Tag>
    const re = />\s*([^<>{}\n][^<>{}]{0,60}?)\s*<\/(\w+)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const label = m[1].trim();
      if (!LABEL.test(label) || !CONTROL_TAGS.has(m[2])) continue;
      jsx.push({
        file: rel(f),
        label,
        tag: m[2],
        line: text.slice(0, m.index).split("\n").length,
      });
    }
    // menu items as data: label: "Mark cleared"
    const dre = /label:\s*"([^"]{1,40})"/g;
    while ((m = dre.exec(text))) {
      if (!LABEL.test(m[1])) continue;
      const after = text
        .slice(m.index, m.index + 400)
        .split("\n")
        .slice(0, 8)
        .join("\n");
      if (/readOnly/.test(after)) continue;
      data.push({
        file: rel(f),
        label: m[1],
        tag: "item",
        line: text.slice(0, m.index).split("\n").length,
      });
    }
  }
  return { jsx, data };
}

describe("read-only gate inventory (B4)", () => {
  const { jsx, data } = scan();

  it("finds the controls (the scan is not vacuous)", () => {
    expect(jsx.filter((h) => GATED_TAGS.has(h.tag)).length).toBeGreaterThanOrEqual(20);
  });

  it("every create / record-payment control is a WriteButton / WriteLink, or a reviewed exemption", () => {
    const ungated = jsx
      .filter((h) => !GATED_TAGS.has(h.tag))
      .filter((h) => !(EXEMPT[h.file]?.labels ?? []).includes(h.label))
      .map((h) => `${h.file}:${h.line} <${h.tag}> "${h.label}"`);
    expect(ungated).toEqual([]);
  });

  it("every menu item that records or clears a payment reads the gate", () => {
    expect(data.map((h) => `${h.file}:${h.line} item "${h.label}"`)).toEqual([]);
  });

  it("every exemption is still in use (a stale entry must be deleted)", () => {
    for (const [file, ex] of Object.entries(EXEMPT)) {
      for (const label of ex.labels) {
        expect(
          jsx.some((h) => h.file === file && h.label === label && !GATED_TAGS.has(h.tag)),
        ).toBe(true);
      }
      expect(ex.why.length).toBeGreaterThan(20);
    }
  });

  it("F3/F4: the order-items save controls (Save draft / Save changes / Publish order) are WriteButtons", () => {
    const src = fs.readFileSync(path.join(WEB, "app/(dashboard)/orders/[id]/page.tsx"), "utf8");
    const re = />\s*(Save draft|Save changes|Publish order)\s*<\/(\w+)>/g;
    const seen: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)))
      if (m[2] === "Button" || m[2] === "WriteButton") seen.push(`${m[1]}:${m[2]}`);
    expect(seen.length).toBeGreaterThanOrEqual(3); // the scan is not vacuous
    expect(seen.filter((x) => !x.endsWith(":WriteButton"))).toEqual([]);
  });

  it("F3/F4 class fix: every app dialog is the ui Modal (so the read-only notice slot reaches all of them)", () => {
    // a dialog built straight on Radix would stay open and silent after a 403 READ_ONLY; only the public marketing
    // header (no workspace, no writes) is exempt
    const offenders = [...walk(path.join(WEB, "app")), ...walk(path.join(WEB, "components"))]
      .filter((f) => /@radix-ui\/react-(alert-)?dialog/.test(fs.readFileSync(f, "utf8")))
      .map(rel)
      .filter((f) => !f.startsWith("app/(marketing)/"))
      // the super-admin Setup review sheet: a bottom/right sheet on the platform-admin side, which has no read-only workspace
      .filter((f) => f !== "app/(platform-admin)/admin/tenants/[id]/_setup/ReviewSheet.tsx")
      // the sign-in sheet (W-2974): it only signs in and writes nothing to the workspace, so there is no refusal to show
      .filter((f) => f !== "components/ReAuthProvider.tsx")
      // a second layer inside an open ui Modal, which shows the notice; the window in it reports a refusal itself
      .filter((f) => f !== "components/InnerWindow.tsx");
    expect(offenders).toEqual([]);
  });
});
