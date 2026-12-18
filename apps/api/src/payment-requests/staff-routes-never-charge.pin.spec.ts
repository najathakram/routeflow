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
/** Files outside payment-requests/ that name the service today (both only in comments). Shrink-only. */
const OUTSIDE_REFERENCERS = [
  "invoices/dto/create-invoice.dto.ts",
  "stripe-connect/stripe-connect.service.ts",
];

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

/** 1. Outside payment-requests/: only the counted files name the service, and nothing calls the card starters. */
export function outsideViolations(files: Record<string, string>): string[] {
  const outside = Object.entries(files).filter(([f]) => !f.startsWith(IN_REQUESTS));
  const referencers = outside
    .filter(([, t]) => t.includes("PaymentRequestsService"))
    .map(([f]) => f);
  const bad = referencers
    .filter((f) => !OUTSIDE_REFERENCERS.includes(f))
    .map((f) => `new referencer ${f}`);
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
      expect(outsideViolations(planted).join("|")).toMatch(/new referencer payments\/staff-charge/);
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
