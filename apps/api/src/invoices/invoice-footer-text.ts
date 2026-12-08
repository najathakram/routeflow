/**
 * W-1486: the invoice footer text, as it prints and as it is limited. ONE module for the line estimate, the print clamp
 * and the write-time refusal, so what is refused, what is measured and what is drawn can never disagree (the PDF template
 * and UpdateInvoiceSettingsDto both import from here). Plain TypeScript: the DTO cannot import the .tsx template.
 *
 * The text is 7pt Helvetica at 1.2 line height in a column 595.28 - 2 * 44 = 507.28pt wide (A4, 44pt a side). The line
 * estimate uses a deliberately wide upper bound per glyph (Helvetica's widest are W 0.944em, M and m 0.833em, capitals up
 * to 0.778em, w 0.722em, @ 1.015em, % 0.889em) and wraps at spaces, so it never counts fewer lines than print.
 */
import { BadRequestException } from "@nestjs/common";
import { registerDecorator, type ValidationOptions } from "class-validator";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { INVOICE_FOOTER_MAX_LINES, INVOICE_FOOTER_TEXT_MAX } from "./invoice-layout";

export const FOOTER_TEXT_SIZE = 7;
const FOOTER_TEXT_WIDTH_PT = 595.28 - 2 * 44;

function footerGlyphEm(ch: string): number {
  if ("WMm@%".includes(ch)) return 0.95;
  if (/[A-Zw]/.test(ch)) return 0.78;
  if (/\s/.test(ch)) return 0.28;
  return 0.56;
}

function footerWordWidth(word: string): number {
  let em = 0;
  for (const ch of word) em += footerGlyphEm(ch);
  return em * FOOTER_TEXT_SIZE;
}

/** Printed lines of one newline-free line, wrapped greedily at spaces; a word wider than the column breaks by character. */
function wrappedLines(line: string): number {
  let lines = 1;
  let used = 0;
  const space = footerGlyphEm(" ") * FOOTER_TEXT_SIZE;
  for (const word of line.split(/\s+/).filter(Boolean)) {
    let w = footerWordWidth(word);
    if (used > 0 && used + space + w <= FOOTER_TEXT_WIDTH_PT) {
      used += space + w;
      continue;
    }
    if (used > 0) {
      lines += 1;
      used = 0;
    }
    while (w > FOOTER_TEXT_WIDTH_PT) {
      lines += 1;
      w -= FOOTER_TEXT_WIDTH_PT;
    }
    used = w;
  }
  return lines;
}

/** The footer text as it prints: trimmed, cut to the 500-character limit, then to the line cap (a blank line counts as one). "" for no text. */
export function footerTextForPrint(text: string | null | undefined): string {
  const t = (text ?? "").trim().slice(0, INVOICE_FOOTER_TEXT_MAX);
  const out: string[] = [];
  let lines = 0;
  for (const line of t.split(/\r?\n/)) {
    const room = INVOICE_FOOTER_MAX_LINES - lines;
    if (room <= 0) break;
    let kept = line;
    while (kept.length > 0 && wrappedLines(kept) > room) kept = kept.slice(0, -1);
    out.push(kept.trimEnd());
    lines += wrappedLines(kept);
    if (kept.length < line.length) break;
  }
  return out.join("\n").trim();
}

/** The estimated printed lines of a whole text, newline-separated lines wrapped, a blank line counting as one. */
function linesOf(text: string): number {
  return text.split(/\r?\n/).reduce((n, line) => n + wrappedLines(line), 0);
}

/** True when the text is over the character limit as sent, or (trimmed, as saved) over the line cap. */
export function footerTextOverLimit(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  return (
    (text ?? "").length > INVOICE_FOOTER_TEXT_MAX ||
    (t.length > 0 && linesOf(t) > INVOICE_FOOTER_MAX_LINES)
  );
}

/** Printed lines of the footer text (after the clamp). 0 for no text. Never more than INVOICE_FOOTER_MAX_LINES. */
export function footerTextLineCount(text: string | null | undefined): number {
  const t = footerTextForPrint(text);
  return t ? linesOf(t) : 0;
}

/** The class-validator constraint name of {@link IsFooterTextWithinLimits} (the global pipe codes it). */
export const FOOTER_TEXT_LIMIT_CONSTRAINT = "isFooterTextWithinLimits";

/** The plain words for the limits, in the coded 400 and (from packages/types) the settings card. */
export const FOOTER_TEXT_LIMIT_MESSAGE = `The footer can be up to ${INVOICE_FOOTER_MAX_LINES} lines and ${INVOICE_FOOTER_TEXT_MAX} characters.`;

/** 400 FOOTER_TEXT_TOO_LONG. Nothing was written. */
export function footerTextTooLong(): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: API_ERROR_CODES.FOOTER_TEXT_TOO_LONG,
    message: FOOTER_TEXT_LIMIT_MESSAGE,
  });
}

/** DTO decorator for the footer text: refuses a text over the limits. Pair with `@IsOptionalNotNull() @IsString()`, so it runs only when the footer is sent. */
export function IsFooterTextWithinLimits(options?: ValidationOptions): PropertyDecorator {
  return (object: object, propertyName: string | symbol) => {
    registerDecorator({
      name: FOOTER_TEXT_LIMIT_CONSTRAINT,
      target: object.constructor,
      propertyName: propertyName as string,
      options: { message: FOOTER_TEXT_LIMIT_MESSAGE, ...options },
      validator: {
        validate: (value: unknown) => typeof value !== "string" || !footerTextOverLimit(value),
      },
    });
  };
}
