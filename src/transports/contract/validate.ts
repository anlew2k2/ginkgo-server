// Request validation against the contract's JSON Schemas (docs/openapi.yaml), shared by REST and MCP.
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { invalidRequest } from "../../domain/errors.ts";
import { CONTRACT_SCHEMA, CONTRACT_SCHEMA_ID } from "./schemas.generated.ts";

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, allowUnionTypes: true, useDefaults: false });
// ajv-formats is CommonJS: the default import is `module.exports`, whose `default` is the plugin.
addFormatsModule.default(ajv);
ajv.addKeyword({ keyword: "example" });
ajv.addSchema(CONTRACT_SCHEMA);

const compiled = new Map<string, ValidateFunction>();

function validatorFor(name: string): ValidateFunction {
  let validate = compiled.get(name);
  if (validate === undefined) {
    validate = ajv.compile({ $ref: `${CONTRACT_SCHEMA_ID}#/$defs/${name}` });
    compiled.set(name, validate);
  }
  return validate;
}

/** Throws 400 INVALID_REQUEST with the schema errors when `value` does not match the named contract schema. */
export function validateContract(name: string, value: unknown, what = "request body"): void {
  check(validatorFor(name), value, what);
}

/** True when `value` matches the named contract schema. */
export function matchesContract(name: string, value: unknown): boolean {
  return validatorFor(name)(value);
}

/**
 * Like `validateContract` for a schema the transports define (for example the decoded query of an operation), which
 * may reference contract schemas as `https://ginkgo.invalid/contract#/$defs/<name>`. `key` caches the compiled schema.
 */
export function validateSchema(key: string, schema: object, value: unknown, what: string): void {
  let validate = compiled.get(key);
  if (validate === undefined) {
    validate = ajv.compile(schema);
    compiled.set(key, validate);
  }
  check(validate, value, what);
}

function check(validate: ValidateFunction, value: unknown, what: string): void {
  if (validate(value)) return;
  const errors = (validate.errors ?? []).slice(0, 10).map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
  throw invalidRequest(`${what} does not match the contract: ${errors.join("; ")}`, { errors });
}
