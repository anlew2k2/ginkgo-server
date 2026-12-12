// HTTP helpers of the REST transport: JSON responses, error mapping, capped body reading.
import { MAX_BODY_BYTES } from "../../domain/contract.ts";
import { ApiError, invalidRequest } from "../../domain/errors.ts";

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

export function markdown(text: string): Response {
  return new Response(text, { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } });
}

function tooLarge(): ApiError {
  return new ApiError("PAYLOAD_TOO_LARGE", `request body exceeds ${MAX_BODY_BYTES} bytes`);
}

/** Reads the body as text, at most MAX_BODY_BYTES (A4); 413 PAYLOAD_TOO_LARGE beyond. */
export async function readBodyText(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw tooLarge();
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Parses a required JSON body. */
export async function readJsonBody(request: Request): Promise<unknown> {
  const text = await readBodyText(request);
  if (text.trim().length === 0) throw invalidRequest("a JSON request body is required");
  return parseJson(text);
}

/** Parses an optional JSON body; an empty body reads as `{}`. */
export async function readOptionalJsonBody(request: Request): Promise<unknown> {
  const text = await readBodyText(request);
  return text.trim().length === 0 ? {} : parseJson(text);
}

function parseJson(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw new ApiError("INVALID_REQUEST", "the request body is not valid JSON", { cause: error });
  }
}
