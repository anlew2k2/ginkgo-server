// Error mapping and JSON responses shared by the REST and MCP transports.
import { ApiError, invalidRequest } from "../../domain/errors.ts";
import { DecodeError } from "../../lib/decode.ts";

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

/** Maps any thrown value to the contract's Error body. Unexpected errors are logged and answered 500 INTERNAL. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof DecodeError) return invalidRequest(error.message);
  console.error(`internal error: ${error instanceof Error ? `${error.name}: ${error.message}` : "unknown"}`);
  return new ApiError("INTERNAL", "internal server error");
}

export function errorResponse(error: unknown): Response {
  const apiError = toApiError(error);
  return json(apiError.status, { error: apiError.toBody() });
}
