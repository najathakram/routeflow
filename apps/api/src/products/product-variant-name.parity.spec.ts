import {
  isPrefixOnly as sharedIsPrefixOnly,
  stripParentPrefix as sharedStrip,
} from "../../../../packages/types/product-variant-name";
import { isPrefixOnly, stripParentPrefix } from "./product-variant-name";

/**
 * W-2482 parity: the api copy of the two variant-name rules and the shared copy (`@routeflow/types`, used by web) are
 * one rule. The api cannot runtime-import the package (its dist runs plain node), so it keeps its own; this spec runs
 * one case table through both and fails the moment they disagree.
 */
const CASES: ReadonlyArray<{
  label: string;
  value: string;
  parentName: string | null;
  stripped: string;
  prefixOnly: boolean;
}> = [
  { label: "bare", value: "Red", parentName: "Acme Blank", stripped: "Red", prefixOnly: false },
  {
    label: "single prefix",
    value: "Acme Blank - Red",
    parentName: "Acme Blank",
    stripped: "Red",
    prefixOnly: false,
  },
  {
    label: "repeated prefix",
    value: "Acme Blank - Acme Blank - Red",
    parentName: "Acme Blank",
    stripped: "Red",
    prefixOnly: false,
  },
  {
    label: "prefix only",
    value: "Acme Blank - ",
    parentName: "Acme Blank",
    stripped: "Acme Blank - ",
    prefixOnly: true,
  },
  {
    label: "repeated prefix only, no trailing space",
    value: "Acme Blank - Acme Blank -",
    parentName: "Acme Blank",
    stripped: "Acme Blank - Acme Blank -",
    prefixOnly: true,
  },
  {
    label: "whitespace and case",
    value: "  ACME   blank  -  Dark  Red ",
    parentName: "Acme Blank",
    stripped: "Dark  Red",
    prefixOnly: false,
  },
  {
    label: "partial word is not a prefix",
    value: "Acme Blanket - Red",
    parentName: "Acme Blank",
    stripped: "Acme Blanket - Red",
    prefixOnly: false,
  },
  {
    label: "regex characters in the parent name",
    value: "Acme (1.5) - Red",
    parentName: "Acme (1.5)",
    stripped: "Red",
    prefixOnly: false,
  },
  {
    label: "no parent name",
    value: "Acme - Red",
    parentName: null,
    stripped: "Acme - Red",
    prefixOnly: false,
  },
];

describe("variant name rules parity (api copy vs @routeflow/types)", () => {
  it.each(CASES)("$label", ({ value, parentName, stripped, prefixOnly }) => {
    expect(sharedStrip(value, parentName)).toBe(stripped);
    expect(stripParentPrefix(value, parentName)).toBe(stripped);
    expect(sharedIsPrefixOnly(value, parentName)).toBe(prefixOnly);
    expect(isPrefixOnly(value, parentName)).toBe(prefixOnly);
  });
});
