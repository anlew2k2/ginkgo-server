// Optional usage fields (API 3.3), decoded the same way from a request body and from a stored row.
import { asInteger, asNonNegativeNumber } from "../lib/decode.ts";
import type { UsageInput } from "./requests.ts";

type OptionalUsage = Pick<UsageInput, "cache_write_tokens" | "cost_usd" | "invocations">;

/** The optional fields present in `record`; `path` prefixes decode errors. */
export function optionalUsageFields(record: Readonly<Record<string, unknown>>, path: string): OptionalUsage {
  const fields: OptionalUsage = {};
  if (record["cache_write_tokens"] !== undefined) fields.cache_write_tokens = asInteger(record["cache_write_tokens"], `${path}cache_write_tokens`);
  if (record["cost_usd"] !== undefined) fields.cost_usd = asNonNegativeNumber(record["cost_usd"], `${path}cost_usd`);
  if (record["invocations"] !== undefined) fields.invocations = asInteger(record["invocations"], `${path}invocations`);
  return fields;
}
