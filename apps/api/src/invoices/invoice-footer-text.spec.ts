/**
 * W-1486 fix round 3 part 2: a footer over the limits is refused at write time with a coded 400 (FOOTER_TEXT_TOO_LONG),
 * only when the footer is in the payload. The line count is the one the PDF prints with (footerTextForPrint).
 */
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { BadRequestException } from "@nestjs/common";
import { UpdateInvoiceSettingsDto } from "../system-config/dto/update-invoice-settings.dto";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  API_ERROR_CODES as SHARED_CODES,
  INVOICE_FOOTER_MAX_LINES as SHARED_MAX_LINES,
  INVOICE_FOOTER_TEXT_MAX as SHARED_TEXT_MAX,
  INVOICE_TEMPLATE_SECTIONS,
} from "@routeflow/types";
import { INVOICE_FOOTER_MAX_LINES, INVOICE_FOOTER_TEXT_MAX } from "./invoice-layout";

const lines = (n: number) => Array.from({ length: n }, () => "x").join("\n");
const props = async (body: Record<string, unknown>) =>
  (await validate(plainToInstance(UpdateInvoiceSettingsDto, body))).map((e) => e.property);

async function refusal(body: Record<string, unknown>): Promise<unknown> {
  try {
    await buildGlobalValidationPipe().transform(body, {
      type: "body",
      metatype: UpdateInvoiceSettingsDto,
    });
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    return (e as BadRequestException).getResponse();
  }
  return null;
}

describe("footerText limits at write time", () => {
  it("takes a footer at the line cap and refuses one line more", async () => {
    expect(await props({ footerText: lines(INVOICE_FOOTER_MAX_LINES) })).toEqual([]);
    expect(await props({ footerText: lines(INVOICE_FOOTER_MAX_LINES + 1) })).toEqual([
      "footerText",
    ]);
  });

  it("refuses a footer that wraps past the cap, and one over the character limit", async () => {
    expect(await props({ footerText: "W".repeat(INVOICE_FOOTER_TEXT_MAX) })).toEqual([]); // 7 lines
    // 15 short lines + 300 W wrapping to 4 = 19 lines, in 330 characters
    expect(await props({ footerText: `${lines(15)}\n${"W".repeat(300)}` })).toEqual(["footerText"]);
    expect(await props({ footerText: "x".repeat(INVOICE_FOOTER_TEXT_MAX + 1) })).toEqual([
      "footerText",
    ]);
  });

  it("answers 400 FOOTER_TEXT_TOO_LONG with the limits in plain words", async () => {
    const body = (await refusal({ footerText: lines(INVOICE_FOOTER_MAX_LINES + 1) })) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      statusCode: 400,
      code: API_ERROR_CODES.FOOTER_TEXT_TOO_LONG,
      message: `The footer can be up to ${INVOICE_FOOTER_MAX_LINES} lines and ${INVOICE_FOOTER_TEXT_MAX} characters.`,
    });
    expect(await refusal({ footerText: "x".repeat(INVOICE_FOOTER_TEXT_MAX + 1) })).toMatchObject({
      code: "FOOTER_TEXT_TOO_LONG",
    });
  });

  it("checks the footer only when it is in the payload (a stored over-limit footer never blocks other fields)", async () => {
    expect(await props({ hideDueTerms: true })).toEqual([]);
    expect(await refusal({ hideDueTerms: true, defaultTerms: "Net 30" })).toBeNull();
    expect(await refusal({ footerText: "" })).toBeNull();
  });
});

describe("the shared copies (packages/types) equal the api's", () => {
  it("limits, error code and the help line the settings card shows", () => {
    expect(SHARED_MAX_LINES).toBe(INVOICE_FOOTER_MAX_LINES);
    expect(SHARED_TEXT_MAX).toBe(INVOICE_FOOTER_TEXT_MAX);
    expect(SHARED_CODES.FOOTER_TEXT_TOO_LONG).toBe(API_ERROR_CODES.FOOTER_TEXT_TOO_LONG);
    const help = INVOICE_TEMPLATE_SECTIONS.find((x) => x.id === "footerText")?.help;
    expect(help).toContain("Up to 18 lines and 500 characters.");
  });
});
