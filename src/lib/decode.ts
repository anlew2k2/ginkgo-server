// Small decoders for values that cross a trust boundary (database rows, YAML, HTTP). They throw DecodeError
// with the path of the offending value instead of casting.

export class DecodeError extends Error {
  override readonly name = "DecodeError";
}

export type UnknownRecord = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown, path: string): UnknownRecord {
  if (!isRecord(value)) throw new DecodeError(`${path}: expected an object`);
  return value;
}

export function asString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new DecodeError(`${path}: expected a string`);
  return value;
}

export function asNullableString(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  return asString(value, path);
}

export function asInteger(value: unknown, path: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?[0-9]+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new DecodeError(`${path}: expected an integer`);
}

export function asNonNegativeNumber(value: unknown, path: string): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  throw new DecodeError(`${path}: expected a non-negative number`);
}

export function asBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new DecodeError(`${path}: expected a boolean`);
  return value;
}

export function asDate(value: unknown, path: string): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  throw new DecodeError(`${path}: expected a timestamp`);
}

export function asNullableDate(value: unknown, path: string): Date | null {
  if (value === null || value === undefined) return null;
  return asDate(value, path);
}

export function asStringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new DecodeError(`${path}: expected an array`);
  return value.map((item, index) => asString(item, `${path}[${index}]`));
}

export function asArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new DecodeError(`${path}: expected an array`);
  return value;
}

export function asOneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  const text = asString(value, path);
  const found = allowed.find((candidate) => candidate === text);
  if (found === undefined) throw new DecodeError(`${path}: unexpected value ${JSON.stringify(text)}`);
  return found;
}

export function asNullableOneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T | null {
  if (value === null || value === undefined) return null;
  return asOneOf(value, allowed, path);
}
