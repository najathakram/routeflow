// The locator a click or fill row step resolves to. `exact: true` in a row makes the name match whole and case-sensitive,
// so "Copy address 1" no longer also matches "Remove copy address 1". Anything but literal true keeps the loose match.
export function locate(page, verb, arg) {
  const exact = arg.exact === true;
  if (verb === "click") return page.getByRole(arg.role, { name: arg.name, exact });
  if (verb === "fill" || verb === "select") return page.getByLabel(arg.label, { exact });
  throw new Error(`no locator for step ${verb}`);
}
