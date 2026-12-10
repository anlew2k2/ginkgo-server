// Stable error codes of the contract (ErrorBody.code) and the HTTP status each maps to.

export const ERROR_STATUS = {
  INVALID_REQUEST: 400,
  WORKFLOW_UNKNOWN: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  INVALID_STATE: 409,
  LEASE_LOST: 409,
  ATTEMPT_CLOSED: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  INTEGRATION_HEAD_MISMATCH: 409,
  WORKSPACE_ALREADY_SET: 409,
  QUESTION_NOT_OPEN: 409,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL: 500,
  WORKFLOWS_UNAVAILABLE: 503,
  SCHEMA_MISMATCH: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, options?: { details?: Record<string, unknown>; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.details = options?.details;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }

  toBody(): ErrorBody {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

export function notFound(what: string): ApiError {
  return new ApiError("NOT_FOUND", `${what} not found`);
}

export function invalidRequest(message: string, details?: Record<string, unknown>): ApiError {
  return new ApiError("INVALID_REQUEST", message, details === undefined ? undefined : { details });
}

export function invalidState(message: string): ApiError {
  return new ApiError("INVALID_STATE", message);
}
