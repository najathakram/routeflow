import { fileBlockedMessage } from "./read-sales-file";

describe("fileBlockedMessage", () => {
  it("names the date-order question, not a missing document", () => {
    const m = fileBlockedMessage(["DATE_ORDER"]);
    expect(m).toMatch(/day-first or month-first/);
    expect(m).not.toMatch(/names no document/);
  });

  it("a self-contradicting file says so", () => {
    expect(fileBlockedMessage(["DATE_ORDER_CONFLICT"])).toMatch(/contradict each other/);
  });

  it("keeps the no-document reason for a row that names none", () => {
    expect(fileBlockedMessage(["BLANK_DOCUMENT_NUMBER"])).toMatch(/names no document/);
  });
});
