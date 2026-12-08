import { CustomersController } from "./customers.controller";
import { SendStatementEmailDto } from "./dto/send-statement-email.dto";

/** W-1475 PR-A: the staff account-statement route adds the grouped `statement` only when an option is sent. */
describe("CustomersController.getAccountStatement options", () => {
  const doc = { openBalance: 100 };
  const view = { kind: "OPEN", sections: [] };
  function make() {
    const customersService = { getAccountStatement: jest.fn().mockResolvedValue(doc) };
    const statementView = {
      forCustomer: jest.fn().mockResolvedValue(view),
      refuseUntilRendered: jest.fn(),
    };
    const statementPdf = { generateCurrent: jest.fn().mockResolvedValue("https://x/pdf") };
    const statementEmail = { send: jest.fn().mockResolvedValue({ success: true }) };
    const controller = new CustomersController(
      customersService as any,
      {} as any,
      statementPdf as any,
      statementEmail as any,
      statementView as any,
    );
    return { controller, customersService, statementView, statementPdf, statementEmail };
  }

  it("with no option answers the document unchanged and reads no view", async () => {
    const { controller, statementView } = make();
    await expect(controller.getAccountStatement("c1", {})).resolves.toBe(doc);
    expect(statementView.forCustomer).not.toHaveBeenCalled();
  });

  it("with an option adds the statement, after the customer lookup", async () => {
    const { controller, customersService, statementView } = make();
    const out = await controller.getAccountStatement("c1", { asOf: "2026-11-30" });
    expect(customersService.getAccountStatement).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ staff: true }),
    );
    expect(statementView.forCustomer).toHaveBeenCalledWith(
      "c1",
      { asOf: "2026-11-30" },
      expect.any(Date),
    );
    expect(out).toEqual({ ...doc, statement: view });
  });

  it("hands the document and the view the same clock", async () => {
    const { controller, customersService, statementView } = make();
    await controller.getAccountStatement("c1", { asOf: "2026-11-30" });
    const docNow = customersService.getAccountStatement.mock.calls[0][1].now;
    expect(docNow).toBeInstanceOf(Date);
    expect(statementView.forCustomer.mock.calls[0][2]).toBe(docNow);
  });

  it("PB6: the pdf is drawn from the same view and clock: the view is built once and handed to the render", async () => {
    const { controller, statementView, statementPdf } = make();
    await controller.getAccountStatementPdf("c1", { asOf: "2026-11-30" });
    expect(statementView.forCustomer).toHaveBeenCalledTimes(1);
    const [, opts, now] = statementView.forCustomer.mock.calls[0];
    expect(opts).toEqual({ asOf: "2026-11-30" });
    expect(statementPdf.generateCurrent).toHaveBeenCalledWith("c1", expect.anything(), now);
  });

  it("refuses options on the pdf before it is made", async () => {
    const { controller, statementView, statementPdf } = make();
    statementView.refuseUntilRendered.mockImplementationOnce(() => {
      throw new Error("STATEMENT_OPTION_NOT_AVAILABLE");
    });
    await expect(controller.getAccountStatementPdf("c1", { asOf: "2026-11-30" })).rejects.toThrow();
    expect(statementPdf.generateCurrent).not.toHaveBeenCalled();
  });

  it("the email body is master's again: no statement option is accepted on it", () => {
    const keys = Object.getOwnPropertyNames(new SendStatementEmailDto());
    expect(keys).not.toEqual(expect.arrayContaining(["kind"]));
    expect(Object.getPrototypeOf(SendStatementEmailDto.prototype)).toBe(Object.prototype);
  });
});
