import { clearableTextField } from "@routeflow/types";

/** B1579 N3: the one wire rule web and mobile send a new invoice's notes and terms through. */
describe("clearableTextField (B1579 N3)", () => {
  it.each([
    ["non-blank, untouched", "  Thanks  ", false, "Thanks"],
    ["non-blank, seeded or edited", "Thanks", true, "Thanks"],
    ["blank, seeded or edited: an explicit clear", "", true, ""],
    ["whitespace only, seeded or edited: an explicit clear", "   ", true, ""],
    ["blank and untouched: no key, the server's default applies", "", false, undefined],
    ["whitespace only and untouched: no key", "  ", false, undefined],
  ])("%s", (_name, value, touched, wire) => {
    expect(clearableTextField(value, touched)).toBe(wire);
  });
});
