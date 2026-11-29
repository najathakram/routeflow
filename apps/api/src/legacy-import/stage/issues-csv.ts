/** The columns of the issue CSV, in order. */
export const ISSUE_CSV_HEADER = [
  "File",
  "Line",
  "Record",
  "Severity",
  "Code",
  "Document",
  "Message",
] as const;

export interface IssueCsvRow {
  fileName: string;
  physicalLine: number;
  recordNo: number | null;
  severity: string;
  code: string;
  sourceDocKey: string | null;
  message: string;
}

/**
 * One CSV cell. A value a spreadsheet would run as a formula (it starts with = + - @ tab or CR) gets a leading
 * apostrophe, so a customer or item name from a file can never execute when the owner opens the issue list.
 */
export function csvCell(value: string | number | null): string {
  let text = value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const issueCsvHeaderLine = (): string => `${ISSUE_CSV_HEADER.join(",")}\r\n`;

export function issueCsvLine(r: IssueCsvRow): string {
  return (
    [r.fileName, r.physicalLine, r.recordNo, r.severity, r.code, r.sourceDocKey, r.message]
      .map(csvCell)
      .join(",") + "\r\n"
  );
}
