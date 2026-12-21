/**
 * W-2128 (W-1474 :126 pin): no staff route can reach the card path, and "paid online" has exactly two writers.
 * The checks are pure functions over a { path: text } map, so the same code runs on the real tree (green) and on
 * a planted fixture (red probe, L-377). Count-pinned and shrink-only (OP-7): a new referencing file is a reviewed change.
 */
import * as fs from "fs";
import * as path from "path";

const SRC = path.join(__dirname, "..");
const IN_REQUESTS = "payment-requests/";
const BUYER_CONTROLLER = "payment-requests/buyer-payments.controller.ts";
/**
 * PaymentRequestsService references per file outside payment-requests/, comments stripped (OP-7, shrink-only).
 * Observed at base: none. The only mentions today (create-invoice.dto.ts 1, stripe-connect.service.ts 2) are doc comments.
 * A code reference, or a stale entry here, fails the whole-map compare.
 */
const OUTSIDE_REFERENCE_COUNTS: Record<string, number> = {};

const stripComments = (text: string) =>
  text
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");

function readTree(dir = SRC, out: Record<string, string> = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) readTree(p, out);
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts"))
      out[path.relative(SRC, p).replace(/\\/g, "/")] = fs.readFileSync(p, "utf8");
  }
  return out;
}

const countIn = (text: string, re: RegExp) => (stripComments(text).match(re) ?? []).length;
const countMap = (files: Record<string, string>, re: RegExp, skip = (_f: string) => false) =>
  Object.fromEntries(
    Object.entries(files)
      .filter(([f]) => !skip(f))
      .map(([f, t]) => [f, countIn(t, re)] as const)
      .filter(([, n]) => n > 0),
  );

/** Per-file count of PaymentRequestsService references outside payment-requests/, comments stripped. */
export const referenceCounts = (files: Record<string, string>) =>
  countMap(files, /\bPaymentRequestsService\b/g, (f) => f.startsWith(IN_REQUESTS));

/** Per-file count of `.createHostedCheckout(` calls anywhere (the provider's own declaration is not a call). */
export const hostedCallSites = (files: Record<string, string>) =>
  countMap(files, /\.createHostedCheckout\(/g);

/** 1. Outside payment-requests/: nothing calls the card starters (the counted map is compared by the test). */
export function outsideViolations(files: Record<string, string>): string[] {
  const outside = Object.entries(files).filter(([f]) => !f.startsWith(IN_REQUESTS));
  const bad: string[] = [];
  for (const [f, t] of outside)
    if (/\b(createCardRequest|createHostedCheckout)\b/.test(stripComments(t)))
      bad.push(`card starter used outside payment-requests/: ${f}`);
  return bad;
}

/** 2. createCardRequest is called only from the buyer controller, and that class is guarded by BuyerJwtAuthGuard. */
export function callSiteViolations(files: Record<string, string>): string[] {
  const bad = Object.entries(files)
    .filter(([f, t]) => f !== BUYER_CONTROLLER && /\.createCardRequest\(/.test(stripComments(t)))
    .map(([f]) => `createCardRequest called from ${f}`);
  const ctl = stripComments(files[BUYER_CONTROLLER] ?? "");
  if (!/@UseGuards\([^)]*BuyerJwtAuthGuard[^)]*\)(\s*@[^\n]*)*\s*export class/.test(ctl))
    bad.push("buyer-payments controller is not guarded by BuyerJwtAuthGuard");
  if ((ctl.match(/\.createCardRequest\(/g) ?? []).length !== 1)
    bad.push("buyer-payments controller must call createCardRequest exactly once");
  return bad;
}

/** 3. BUYER_ONLINE writers: BUYER_CARD_RECORDER once (writeSettlement), BUYER_APPROVAL once (approve, method CASH). */
export function writerViolations(files: Record<string, string>): string[] {
  const code = Object.fromEntries(Object.entries(files).map(([f, t]) => [f, stripComments(t)]));
  const WRITER = "invoices/payment-row-writer.ts";
  const bad: string[] = [];
  const recorderUses = Object.entries(code).flatMap(([f, t]) =>
    f === WRITER ? [] : (t.match(/by:\s*BUYER_CARD_RECORDER\b/g) ?? []).map(() => f),
  );
  if (recorderUses.join() !== `${IN_REQUESTS}payment-requests.service.ts`)
    bad.push(`BUYER_CARD_RECORDER uses: [${recorderUses.join(", ")}]`);
  const approvalUses = Object.entries(code).flatMap(([f, t]) =>
    f === WRITER ? [] : (t.match(/"BUYER_APPROVAL"/g) ?? []).map(() => f),
  );
  if (approvalUses.join() !== `${IN_REQUESTS}payment-requests.service.ts`)
    bad.push(`BUYER_APPROVAL uses: [${approvalUses.join(", ")}]`);
  const svc = code[`${IN_REQUESTS}payment-requests.service.ts`] ?? "";
  const at = svc.indexOf('"BUYER_APPROVAL"');
  const approveCall = svc.slice(Math.max(0, svc.lastIndexOf("recordStandalonePayment", at)), at);
  if (!/method:\s*"CASH"/.test(approveCall))
    bad.push("approve's BUYER_ONLINE write is not method CASH");
  const literals = Object.entries(code).filter(
    ([f, t]) => f !== WRITER && /via:\s*"BUYER_ONLINE"/.test(t),
  );
  if (literals.length)
    bad.push(`a literal via: "BUYER_ONLINE" outside the writer: ${literals.map(([f]) => f)}`);
  return bad;
}

const tree = readTree();

describe("staff routes never reach the card path (W-2128)", () => {
  it("outside payment-requests/, only the counted files reference PaymentRequestsService and none calls createCardRequest or createHostedCheckout", () => {
    expect(outsideViolations(tree)).toEqual([]);
    expect(referenceCounts(tree)).toEqual(OUTSIDE_REFERENCE_COUNTS);
  });

  it("createHostedCheckout is called from exactly one site, payment-requests.service.ts", () => {
    expect(hostedCallSites(tree)).toEqual({ [`${IN_REQUESTS}payment-requests.service.ts`]: 1 });
  });

  it("createCardRequest is called only from buyer-payments.controller.ts, and that class is guarded by BuyerJwtAuthGuard", () => {
    expect(callSiteViolations(tree)).toEqual([]);
  });

  it("BUYER_ONLINE has exactly two writers: BUYER_CARD_RECORDER in writeSettlement and BUYER_APPROVAL in approve, whose method is CASH", () => {
    expect(writerViolations(tree)).toEqual([]);
  });

  describe("red probes: each planted fixture trips its check", () => {
    it("a staff controller that injects the service and calls the card starter", () => {
      const planted = {
        ...tree,
        "payments/staff-charge.controller.ts":
          "constructor(private readonly svc: PaymentRequestsService) {}\nthis.svc.createCardRequest({});",
      };
      expect(referenceCounts(planted)).toEqual({ "payments/staff-charge.controller.ts": 1 });
      expect(outsideViolations(planted).join("|")).toMatch(/card starter used outside/);
    });

    it("a planted injection into stripe-connect.service.ts changes the pinned counts", () => {
      const f = "stripe-connect/stripe-connect.service.ts";
      const planted = {
        ...tree,
        [f]: `${tree[f]}\nclass X { constructor(private readonly svc: PaymentRequestsService) {} }`,
      };
      expect(referenceCounts(planted)).not.toEqual(OUTSIDE_REFERENCE_COUNTS);
      expect(referenceCounts(planted)[f]).toBe(1);
    });

    it("a stale pinned entry (the reference was removed) also fails the map compare", () => {
      expect(referenceCounts(tree)).not.toEqual({
        ...OUTSIDE_REFERENCE_COUNTS,
        "invoices/dto/create-invoice.dto.ts": 1,
      });
    });

    it("a second createHostedCheckout caller", () => {
      const planted = {
        ...tree,
        "stripe-connect/stripe-connect.service.ts": `${tree["stripe-connect/stripe-connect.service.ts"]}\nthis.provider.createHostedCheckout({});`,
      };
      expect(hostedCallSites(planted)).not.toEqual(hostedCallSites(tree));
      expect(outsideViolations(planted).join("|")).toMatch(/card starter used outside/);
    });

    it("a second createCardRequest call site inside payment-requests/", () => {
      const planted = {
        ...tree,
        [`${IN_REQUESTS}payment-requests.controller.ts`]:
          tree[`${IN_REQUESTS}payment-requests.controller.ts`] +
          "\nthis.svc.createCardRequest({});",
      };
      expect(callSiteViolations(planted).join("|")).toMatch(
        /called from payment-requests\/payment-requests.controller/,
      );
    });

    it("a third BUYER_CARD_RECORDER use", () => {
      const planted = {
        ...tree,
        "invoices/staff-card.ts": "record({ by: BUYER_CARD_RECORDER });",
      };
      expect(writerViolations(planted).join("|")).toMatch(/BUYER_CARD_RECORDER uses/);
    });
  });
});
