import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { useUnknownCode } from "./use-unknown-code";

/** W-3600 (R-5145 a, b): only a scanner's digits at the end of the field are taken out. */
const CODE = "0999999";
it.each([
  ["a scan behind the name", `Widget${CODE}`, CODE, "Widget"],
  ["a scan over the selected name", CODE, CODE, "Widget"],
  ["a word typed fast", "marlin", "marlin", null],
  ["a product picked meanwhile holds the text", "Blue marlin rod", "marlin", null],
  ["a product picked meanwhile holds the digits", `Acme ${CODE} rod`, CODE, null],
  ["the code twice: the last one goes", `${CODE} ${CODE}`, CODE, `${CODE} `],
])("%s", (_name, typed, code, expected) => {
  const input = document.createElement("input");
  input.value = typed;
  const putBack = jest.fn();
  const { result } = renderHook(() => useUnknownCode({ current: input }, putBack));
  result.current.before.current = "Widget";
  act(() => result.current.unknownCode(code));
  expect(putBack.mock.calls).toEqual(expected === null ? [] : [[expected]]);
});

it.each([
  ["behind the picked name: the name comes back", "WidgetACME-12X", "Widget", "Widget"],
  ["behind text that was never a product: it stays", "WidgetACME-12X", undefined, null],
  ["another product was picked meanwhile", "Gadget", "Widget", null],
])("a code with letters, %s", (_name, typed, picked, expected) => {
  const input = document.createElement("input");
  input.value = typed;
  const putBack = jest.fn();
  const { result } = renderHook(() => useUnknownCode({ current: input }, putBack, picked));
  act(() => result.current.unknownCode("ACME-12X"));
  expect(putBack.mock.calls).toEqual(expected === null ? [] : [[expected]]);
});
