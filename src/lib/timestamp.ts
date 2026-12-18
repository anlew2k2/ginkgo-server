// RFC 3339 times compared exactly at microsecond precision: canonical UTC text for SQL, and rendering of a database
// time kept as microseconds since the epoch (JavaScript dates stop at milliseconds).

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/**
 * `YYYY-MM-DDTHH:MM:SS.ffffffZ` for an RFC 3339 time, or null when it is not one this server compares exactly: more
 * than microsecond precision, a leap second, an impossible date, an offset beyond ±23:59, or a UTC time outside the
 * years 1 to 9999. The offset is applied here, so PostgreSQL only ever parses UTC.
 */
export function canonicalUtc(text: string): string | null {
  const match = RFC3339.exec(text);
  if (match === null) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const fraction = (match[7] ?? "").padEnd(6, "0");
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined || second === undefined) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const offsetHours = Number(match[9] ?? "0");
  const offsetMinutes = Number(match[10] ?? "0");
  if (offsetHours > 23 || offsetMinutes > 59) return null;
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day) return null;
  const sign = match[8] === "-" ? -1 : 1;
  const utc = new Date(local.getTime() - sign * (offsetHours * 60 + offsetMinutes) * 60_000);
  const utcYear = utc.getUTCFullYear();
  if (utcYear < 1 || utcYear > 9999) return null;
  return `${pad(utcYear, 4)}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}T${pad(utc.getUTCHours())}:${pad(utc.getUTCMinutes())}:${pad(utc.getUTCSeconds())}.${fraction}Z`;
}

/** RFC 3339 UTC text with microseconds of a time given as microseconds since the epoch (decimal text). */
export function isoFromEpochMicros(micros: string): string {
  const total = BigInt(micros);
  let milliseconds = total / 1000n;
  let rest = total % 1000n;
  if (rest < 0n) {
    rest += 1000n;
    milliseconds -= 1n;
  }
  return new Date(Number(milliseconds)).toISOString().replace(/Z$/, `${String(rest).padStart(3, "0")}Z`);
}
