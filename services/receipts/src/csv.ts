/**
 * RFC 4180 CSV. A field is quoted when it holds a comma, quote, CR or LF; quotes are doubled. Rows end with CRLF.
 * Spreadsheet formula injection: text cells starting with = + - @ TAB or CR get a leading apostrophe, so a hostile
 * string can't run as a formula when finance opens the export. Numbers are written as-is.
 */
export type Cell = string | number | boolean | null | undefined;

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(v: Cell): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  let s = v;
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
