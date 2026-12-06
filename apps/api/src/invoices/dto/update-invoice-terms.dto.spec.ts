import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { UpdateInvoiceTermsDto } from "./update-invoice-terms.dto";

/** W-1487 item 22: the post-issue terms edit takes only a label the API understands (`@IsPaymentTerm`), or "" to clear. */
const errorsFor = (paymentTermsLabel: unknown) =>
  validateSync(plainToInstance(UpdateInvoiceTermsDto, { paymentTermsLabel })).map(
    (e) => e.property,
  );

describe("UpdateInvoiceTermsDto.paymentTermsLabel", () => {
  it.each(["Net 30 days", "net 30", "Net 0", "Net 400", "Net 7.5", " Net 30", "Monthly"])(
    "%j is refused (400)",
    (label) => expect(errorsFor(label)).toEqual(["paymentTermsLabel"]),
  );
  it.each(["Due on Receipt", "Net 7", "Net 30", "Net 90", "Net 21", ""])(
    "%j is accepted",
    (label) => expect(errorsFor(label)).toEqual([]),
  );
  it("absent is accepted (leave unchanged)", () => {
    expect(validateSync(plainToInstance(UpdateInvoiceTermsDto, {}))).toEqual([]);
  });
});
