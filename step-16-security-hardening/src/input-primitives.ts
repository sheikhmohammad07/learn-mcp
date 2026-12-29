import { z } from "zod";

// Tab, line feed and carriage return are legitimate in text fields; the other
// C0 controls and DEL only hide payloads or break terminal/log output.
const forbiddenControlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export const CONTROL_CHARS_MESSAGE = "Remove control characters (line breaks and tabs are allowed).";

export function hasNoControlChars(value: string): boolean {
  return !forbiddenControlChars.test(value);
}

export const MIN_BUSINESS_YEAR = 1900;
export const MAX_BUSINESS_YEAR = 2100;

/** Five years, including leap days: enough for multi-year trends, bounded enough to index. */
export const MAX_DATE_SPAN_DAYS = 1_830;
export const MAX_DATE_SPAN_MESSAGE = "Keep the date range to 5 years (1,830 days) or less.";

/** PostgreSQL `integer` (int4) maximum; order IDs are int4 and cast with `::integer`. */
export const MAX_INT4 = 2_147_483_647;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Any real calendar date YYYY-MM-DD with a four-digit year (for cursor values read from the DB). */
export function isRealCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC treats years 0..99 as 1900..1999 unless set explicitly.
  date.setUTCFullYear(year);
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

/** Business dates match CSV import rules (isRealIsoDate): 1900-01-01 to 2100-12-31. */
export function isBusinessDate(value: string): boolean {
  if (!isRealCalendarDate(value)) return false;
  const year = Number(value.slice(0, 4));
  return year >= MIN_BUSINESS_YEAR && year <= MAX_BUSINESS_YEAR;
}

export const businessDateSchema = z.iso.date()
  .refine(isBusinessDate, "Use a real date between 1900-01-01 and 2100-12-31.");

export function dateSpanDays(fromDate: string, toDate: string): number {
  return (Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS;
}

export function isUuidText(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
