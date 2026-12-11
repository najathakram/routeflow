import { fileBlockedMessage } from "./read-sales-file";

describe("fileBlockedMessage", () => {
  it("names the date-order question, not a missing document", () => {
    const m = fileBlockedMessage(["DATE_ORDER"]);
    expect(m).toBe("How are dates written in this file? Nothing was saved from this file yet.");
    expect(m).not.toMatch(/names no document/);
  });

  it("a self-contradicting file says so", () => {
    expect(fileBlockedMessage(["DATE_ORDER_CONFLICT"])).toBe(
      "Some dates in this file are day first and some are month first. Fix them in your accounting software, then upload again. Nothing was saved from this file yet.",
    );
  });

  it("keeps the no-document reason for a row that names none", () => {
    expect(fileBlockedMessage(["BLANK_DOCUMENT_NUMBER"])).toMatch(/names no document/);
  });
});
