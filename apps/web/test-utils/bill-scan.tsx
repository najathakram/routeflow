import * as React from "react";
import { act, cleanup, fireEvent, renderWithProviders, screen, within } from "./render";
import userEvent from "@testing-library/user-event";

/**
 * W-3266: the real supplier bill pages with only the server's answers made up. A test is a line of steps, and each
 * lookup answers when a step says so. A = a case of 5 (AP its piece code), B and D = pieces, N = no cost, Z = unknown,
 * E = the lookup fails, M = no exact match, one near.
 */
const COLA = { id: "A", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 };
const BAG = { id: "B", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
const NEW = { id: "N", name: "Acme New", unit: "piece" };
const ICE = { id: "D", name: "Acme Ice", unit: "piece", averageCost: "12", unitsPerBox: 1 };
const PRODUCTS = [COLA, BAG, NEW, ICE];
const FOUND: Record<string, object> = {
  CASEAA1: { ...COLA, scanMatch: { levels: ["BOX"] } },
  PIECEA1: { ...COLA, scanMatch: { levels: ["UNIT"] } },
  BAGBBB1: BAG,
  ICEDDD1: ICE,
  NEWNNN1: NEW,
};
const CODE: Record<string, string> = {
  A: "CASEAA1",
  AP: "PIECEA1",
  B: "BAGBBB1",
  D: "ICEDDD1",
  N: "NEWNNN1",
  Z: "UNKNZZ1",
  E: "FAILEE1",
  M: "NEARMM1",
};

let pending: Array<{ code: string; answer: (lost: boolean) => void }> = [];
let posts: Array<{ items: Array<Record<string, unknown>> }> = [];
let failNext = 0;
let saved: object | undefined;
let presses: string[] = [];

export const billApi = {
  get(url: string, config?: { params?: { search?: string; scanCode?: string } }) {
    if (url.startsWith("/products/barcode/")) {
      const code = decodeURIComponent(url.slice(18));
      return new Promise((resolve, reject) =>
        pending.push({
          code,
          answer: (lost) =>
            FOUND[code] && !lost
              ? resolve({ data: FOUND[code] })
              : reject({ response: { status: lost || code === CODE.E ? 500 : 404 } }),
        }),
      );
    }
    const data = (() => {
      if (url === "/products") {
        const { search = "", scanCode } = config?.params ?? {};
        if (scanCode) return { data: scanCode === CODE.M ? [ICE] : [] };
        return { data: PRODUCTS.filter((p) => p.name.includes(search)) };
      }
      if (url === "/vendor-bills")
        return {
          data: [],
          meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 },
        };
      if (url === "/vendor-bills/bill-1") return saved;
      if (url === "/inventory/suppliers") return [{ id: "s1", name: "Acme Supply" }];
      return url.includes("purchase-orders") ? { data: [] } : [];
    })();
    return Promise.resolve({ data });
  },
  send(url: string, body: (typeof posts)[number]) {
    if (!url.startsWith("/vendor-bills")) return Promise.resolve({ data: {} });
    posts.push(body);
    if (failNext-- > 0) return Promise.reject({ response: { status: 500, data: {} } });
    return Promise.resolve({ data: saved ?? { id: "n1", billNumber: "X1" } });
  },
};

/** A saved draft: 2 cases of A at 40.00, 3 of D at 11.00, and a line with no product. */
const SAVED_LINES = [
  {
    id: "i1",
    description: COLA.name,
    productId: "A",
    qty: 2,
    unitCost: 40,
    packSize: 5,
    lineTotal: 80,
  },
  { id: "i2", description: ICE.name, productId: "D", qty: 3, unitCost: 11, lineTotal: 33 },
  { id: "i3", description: "Freight", productId: null, qty: 1, unitCost: 9, lineTotal: 9 },
];

const root = () => (saved ? document.body : screen.getByRole("dialog", { name: /New supplier/ }));
export const scanBox = () => within(root()).getByPlaceholderText(/^Scan barcode or enter SKU/);
const button = (name: RegExp) => within(root()).getAllByRole("button", { name })[0];
const tick = (ms = 0) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

function lines() {
  const packs = root().querySelectorAll<HTMLInputElement>(
    'input[id^="vb-pack-"],input[id^="vb-edit-pack-"]',
  );
  return Array.from(packs, (pack) => {
    const line = (
      saved ? pack.parentElement!.parentElement : pack.closest(".rounded-lg")
    ) as HTMLElement;
    const [qty, , cost] = Array.from(line.querySelectorAll<HTMLInputElement>("[type=number]"));
    const product = line.querySelector<HTMLInputElement>("[type=text]")!;
    return { line, product, qty, pack, cost };
  });
}
const letter = (name: string) => PRODUCTS.find((p) => p.name === name)?.id ?? (name || "empty");
const words = (name: string, qty: unknown, pack: unknown, cost: unknown) =>
  `${letter(name)} ${qty}${Number(pack) > 1 ? `x${pack}` : ""} at ${cost === "" ? "?" : Number(cost)}`;
/** The lines on the screen, such as "A 2x5 at 41.25 + B 1 at 2.5" (2 cases of 5). */
export const shown = () =>
  lines()
    .map((l) => words(l.product.value, l.qty.value, l.pack.value, l.cost.value))
    .join(" + ");
/** The lines of the last bill sent; a stored line total that goes along is shown as "= 80". */
export const sent = () =>
  (posts.at(-1)?.items ?? [])
    .map(
      (i) =>
        words(String(i.description), i.qty, i.packSize, i.unitCost) +
        (i.lineTotal == null ? "" : ` = ${i.lineTotal}`),
    )
    .join(" + ");
export const timesSent = () => posts.length;
/** What each press of Create or Save did: "sent", "refused" or "busy". */
export const pressed = () => presses.join(" ");
export const lastSent = () => posts.at(-1);

async function step(text: string) {
  const [verb, ...rest] = text.split(" ");
  const user = userEvent.setup({ delay: null, pointerEventsCheck: 0 });
  const line = lines()[Number(rest[0])];
  const fill = async (field: HTMLInputElement) => {
    await user.click(field);
    field.select();
    await user.keyboard(rest[1]);
  };
  if (verb === "box") {
    scanBox().focus();
    await user.keyboard(`${CODE[rest[0]]}{Enter}`);
  } else if (verb === "own") {
    await user.click(line.product);
    await tick();
    await user.keyboard(`${CODE[rest[1]]}{Enter}`);
  } else if (verb === "answer" || verb === "lose") {
    // several letters: those answers come in the same moment; `lose`: the lookup of a good code fails
    await act(async () => {
      for (const c of rest) {
        const [asked] = pending.splice(
          pending.findIndex((p) => p.code === CODE[c]),
          1,
        );
        asked.answer(verb === "lose");
      }
    });
    await tick(20);
  } else if (verb === "qty" || verb === "pack" || verb === "cost") await fill(line[verb]);
  else if (verb === "keys") await user.keyboard(rest[0]);
  else if (verb === "add") fireEvent.click(button(/Add Item/i));
  else if (verb === "remove") {
    const bin = line.line.querySelector("svg.lucide-trash-2, svg.lucide-trash2");
    fireEvent.click(bin?.closest("button") ?? within(line.line).getByTitle("Remove line"));
  } else if (verb === "save") {
    const before = posts.length;
    const save = button(saved ? /save changes/i : /create bill/i) as HTMLButtonElement;
    const busy = save.disabled;
    fireEvent.click(save);
    await tick();
    presses.push(busy ? "busy" : posts.length > before ? "sent" : "refused");
  } else if (verb === "cancel") fireEvent.click(button(/^cancel$/i));
  else if (verb === "edit") fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
  else if (verb === "fail") failNext = 1;
  else throw new Error(`No such step: ${text}`);
  await tick();
  await tick(5);
}
/** "box A, answer A, save": one after the other. */
export async function run(steps: string) {
  for (const s of steps.split(", ")) await step(s);
}

/** `lineOne` changes the saved draft's first line. */
export async function openBill(
  Page: React.ComponentType,
  kind: "new" | "saved",
  lineOne: object = {},
) {
  cleanup();
  pending = [];
  posts = [];
  presses = [];
  failNext = 0;
  saved =
    kind === "saved"
      ? {
          id: "bill-1",
          billNumber: "BILL-000001",
          supplierId: "s1",
          supplier: { id: "s1", name: "Acme Supply" },
          status: "DRAFT",
          billDate: "2026-12-01",
          dueDate: "2026-12-31",
          totalOwed: 122,
          totalPaid: 0,
          payments: [],
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
          items: SAVED_LINES.map((l, i) => (i ? l : { ...l, ...lineOne })),
        }
      : undefined;
  Element.prototype.scrollIntoView = () => {};
  renderWithProviders(<Page />);
  if (saved) return step("edit");
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier/ });
  await within(dialog).findByRole("option", { name: "Acme Supply" });
  fireEvent.change(within(dialog).getAllByRole("combobox")[0], { target: { value: "s1" } });
  const due = dialog.querySelectorAll('input[type="date"]')[1];
  fireEvent.change(due, { target: { value: "2027-01-30" } });
}
