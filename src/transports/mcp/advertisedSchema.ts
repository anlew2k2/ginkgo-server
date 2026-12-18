// An MCP input schema that advertises the tool's JSON Schema in tools/list but lets every argument object through to
// the tool, which validates it itself. Tools whose arguments stand for REST path and query parameters use it, so a
// malformed value answers the same Error body as REST instead of the SDK's plain-text validation message.
import type { JsonSchemaType, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { isRecord, type UnknownRecord } from "../../lib/decode.ts";

export function advertisedSchema(schema: JsonSchemaType): StandardSchemaWithJSON<UnknownRecord, UnknownRecord> {
  return {
    "~standard": {
      version: 1,
      vendor: "ginkgo",
      jsonSchema: { input: () => schema, output: () => schema },
      // The protocol still requires an argument object; its fields are the tool's to check.
      validate: (data: unknown) => (isRecord(data) ? { value: data } : { issues: [{ message: "arguments must be an object" }] }),
    },
  };
}
