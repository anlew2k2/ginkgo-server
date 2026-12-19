// Path parameters by kind (protocol §14 routing), shared by REST captures and the MCP arguments that stand for them,
// so both transports answer the same Error body for the same malformed value.
import { invalidRequest, notFound } from "../../domain/errors.ts";
import { matchesContract, validateContract } from "./validate.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `components.parameters.StageId` of the contract. */
const STAGE_ID = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * How a path parameter is validated. `uuid`: a task or run id, malformed answers 404 (it names nothing). `attempt`:
 * an attempt id, malformed answers 400 as for worker operations. `stage` and `step`: malformed answers 404. `slug`
 * and `version`: malformed answers 400.
 */
export type ParamKind = "uuid" | "attempt" | "stage" | "step" | "slug" | "version";

/** Validates one path parameter by kind; returns it normalized (ids lowercased). */
export function checkPathParam(kind: ParamKind, value: string): string {
  switch (kind) {
    case "uuid":
      if (UUID.test(value)) return value.toLowerCase();
      throw notFound("resource");
    case "attempt":
      if (UUID.test(value)) return value.toLowerCase();
      throw invalidRequest("the attempt id must be a UUID");
    case "stage":
      if (STAGE_ID.test(value)) return value;
      throw notFound("stage");
    case "step":
      if (matchesContract("StepKey", value)) return value;
      throw notFound("step");
    case "slug":
      validateContract("Slug", value, "slug");
      return value;
    case "version":
      validateContract("WorkflowVersion", value, "version");
      return value;
  }
  throw new Error(`unknown path parameter kind ${String(kind)}`);
}
