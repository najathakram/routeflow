/** W-3302: random scan stories, played on New bill and on a saved draft (their line-scan specs). */
export const CODES = { "100001": "Cola", "200002": "Bag", "300003": "Crate" } as const;
export const UNKNOWN = "900009";
type Name = (typeof CODES)[keyof typeof CODES];
/** A line at the start: a product and its count, `emptied` by hand or not; none is an added line. */
export type StoryLine = { name: Name; qty: number; emptied?: boolean } | null;
type Scan = { code: string; at: number | "box" };
type Step =
  Scan | { bin: number } | { pick: Name; at: number; typed: boolean } | { answer: number };

export interface StoryForm {
  open(lines: StoryLine[]): Promise<void>;
  scan(at: number | "box", code: string): void;
  /** The lookup of the n-th scan answers. */
  answer(n: number): Promise<void>;
  bin(at: number): void;
  pick(at: number, name: Name, typed: boolean): Promise<void>;
  /** The line has a product, and its field was not emptied. */
  filled(at: number): boolean;
  /** Pieces or cases of each product on the bill. */
  totals(): Promise<string[]>;
}

const isScan = (step: Step): step is Scan => "code" in step;

/** Up to 4 lines (twins among them), 3 scans, answers in any order, and mostly one bin or pick in between. */
function story(seed: number, canEmpty: boolean) {
  let s = seed * 7919 + 1;
  const pick = (n: number) => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0;
    return ((s ^ (s >>> 13)) >>> 0) % n;
  };
  const codes = Object.keys(CODES) as Array<keyof typeof CODES>;
  const names = Object.values(CODES);
  const lines = Array.from({ length: 2 + pick(3) }, (_, i): StoryLine => {
    const kind = pick(5);
    if (kind < 2) return null;
    return { name: kind === 4 ? "Bag" : "Cola", qty: 2 + 5 * (i % 2) };
  });
  const emptied = canEmpty && pick(2) ? lines.findIndex((l) => l?.name === "Cola") : -1;
  if (emptied >= 0) lines[emptied] = { ...lines[emptied]!, emptied: true };
  const hand = pick(4) ? 1 + pick(3) : 0; // after that many scans
  const steps: Step[] = [];
  for (let n = 1; n <= 3; n++) {
    // Only what stays after a bin, so a place is a line of the start.
    const at = pick(4) === 0 ? "box" : pick(lines.length - 1);
    // An emptied line is scanned first: until then it still counts as its old product, as on master.
    if (n === 1 && emptied >= 0) steps.push({ code: codes[1 + pick(2)], at: emptied });
    else steps.push({ code: !hand && pick(5) === 0 ? UNKNOWN : codes[pick(3)], at });
    if (n !== hand) continue;
    const spot = pick(lines.length);
    const last = steps[steps.length - 1] as Scan;
    const line = pick(3) && last.at !== "box" ? last.at : spot; // mostly the line just scanned
    steps.push(pick(2) ? { bin: line } : { pick: names[pick(3)], at: line, typed: pick(2) === 0 });
  }
  for (let n = 0; n < 3; n++) {
    const from = steps.indexOf(steps.filter(isScan)[n]) + 1;
    steps.splice(from + pick(steps.length - from + 1), 0, { answer: n });
  }
  return { lines, steps };
}

async function hand(form: StoryForm, step: Step) {
  if ("bin" in step) form.bin(step.bin);
  else if ("pick" in step) await form.pick(step.at, step.pick, step.typed);
}

/**
 * Plays a story twice: as it is, and with each answer at once. By hand while scans are out: a pick stands for the last
 * scan of its line (of a line that had a product, only when that found the same one), a bin takes the first one of a
 * line without a product along; every other scan that is out counts on the bill.
 */
export async function play(form: StoryForm, seed: number, again: () => void) {
  const { lines, steps } = story(seed, "canEmpty" in form);
  const scans: Array<Scan & { answered?: boolean }> = [];
  let plain: Step[] = [];
  await form.open(lines);
  for (const step of steps) {
    if (isScan(step)) {
      const scan = { ...step };
      scans.push(scan);
      plain.push(scan);
      form.scan(step.at, step.code);
    } else if ("answer" in step) {
      scans[step.answer].answered = true;
      await form.answer(step.answer);
    } else {
      const own = "bin" in step ? step.bin : step.at;
      const waits = !form.filled(own); // the line waits for its scans, each for the one before it
      const mine = scans.filter((s) => s.at === own);
      const first = mine.findIndex((s) => !s.answered);
      const out = first < 0 ? [] : mine.slice(first).filter((s) => waits || !s.answered);
      let gone: Scan | undefined;
      if (waits) gone = "bin" in step ? out[0] : out[out.length - 1];
      else if (
        "pick" in step &&
        CODES[out[out.length - 1]?.code as keyof typeof CODES] === step.pick
      )
        gone = out[out.length - 1];
      const bill = scans.filter(
        (s) => !s.answered && !out.includes(s) && (s.at === "box" || form.filled(s.at)),
      );
      const late = scans.filter((s) => s !== gone && (out.includes(s) || bill.includes(s)));
      plain = plain.filter((s) => s !== gone && !late.includes(s as Scan));
      plain.push(step, ...late.map((s) => ({ code: s.code, at: "box" as const })));
      await hand(form, step);
    }
  }
  const got = await form.totals();
  again();
  await form.open(lines);
  let n = 0;
  for (const step of plain) {
    if (!isScan(step)) await hand(form, step);
    else {
      form.scan(step.at, step.code);
      await form.answer(n++);
    }
  }
  return { story: JSON.stringify({ lines, steps }), got, right: await form.totals() };
}
