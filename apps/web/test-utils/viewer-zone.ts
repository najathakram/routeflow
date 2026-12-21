/**
 * Makes the viewer's time zone part of a test. A `toLocaleDateString` call that names no `timeZone` reads in
 * `zone`, whatever zone the machine runs in; a call that names one (a calendar date in "UTC") is untouched.
 * Call it at the top of a describe or test file; it installs a spy before each test and restores it after.
 */
export function viewAsZone(zone: string): void {
  let spy: jest.SpyInstance | undefined;
  beforeEach(() => {
    const original = Date.prototype.toLocaleDateString;
    spy = jest.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
      this: Date,
      locales?,
      options?,
    ) {
      return original.call(this, locales, { ...options, timeZone: options?.timeZone ?? zone });
    });
  });
  afterEach(() => spy?.mockRestore());
}
