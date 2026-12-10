// Constants fixed by the contract (docs/openapi.yaml, A4).

/** `api_version` of GET /meta: major.minor (C4). */
export const API_VERSION = "1.0";

/** Request body cap (A4): larger bodies answer 413 PAYLOAD_TOO_LARGE. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
