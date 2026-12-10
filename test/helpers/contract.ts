// Contract checks for tests: every REST response is validated against its response schema in docs/openapi.yaml.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { parse } from "yaml";

const OPENAPI_PATH = fileURLToPath(new URL("../../docs/openapi.yaml", import.meta.url));
const ID = "https://ginkgo.invalid/openapi-test";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rewrite(value: Json): Json {
  if (Array.isArray(value)) return value.map(rewrite);
  if (isObject(value)) {
    const out: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = key === "$ref" && typeof item === "string" ? item.replace("#/components/schemas/", `${ID}#/$defs/`) : rewrite(item);
    }
    return out;
  }
  return value;
}

function child(value: Json | undefined, key: string): JsonObject {
  if (!isObject(value) || !isObject(value[key])) throw new Error(`openapi.yaml: missing ${key}`);
  return value[key];
}

const doc: unknown = parse(readFileSync(OPENAPI_PATH, "utf8"));
if (!isObject(doc)) throw new Error("openapi.yaml is not an object");
const components = child(doc, "components");
const schemas = child(components, "schemas");
const responses = child(components, "responses");
const paths = child(doc, "paths");

// Contract defect workaround (reported): `Intent` and `RunWorkspace` are `allOf: [Workspace, {...}]` while `Workspace`
// has `additionalProperties: false`, which makes both unsatisfiable for any non-null value. Response validation drops
// that keyword from `Workspace` only; request validation in the server keeps it.
const responseDefs = rewrite(schemas);
if (isObject(responseDefs) && isObject(responseDefs["Workspace"])) delete responseDefs["Workspace"]["additionalProperties"];

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormatsModule.default(ajv);
ajv.addSchema({ $id: ID, $defs: responseDefs });

interface Operation {
  method: string;
  template: string;
  pattern: RegExp;
  responses: JsonObject;
}

const operations: Operation[] = [];
for (const [template, item] of Object.entries(paths)) {
  if (!isObject(item)) continue;
  const pattern = new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`);
  for (const [method, operation] of Object.entries(item)) {
    if (!isObject(operation) || !isObject(operation["responses"])) continue;
    operations.push({ method: method.toUpperCase(), template, pattern, responses: operation["responses"] });
  }
}

const cache = new Map<string, ValidateFunction | "none">();

function responseSchema(operation: Operation, status: number): ValidateFunction | "none" {
  const key = `${operation.method} ${operation.template} ${status}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  let response = operation.responses[String(status)];
  if (response === undefined) throw new Error(`${key}: status not in the contract`);
  if (isObject(response) && typeof response["$ref"] === "string") {
    response = responses[response["$ref"].replace("#/components/responses/", "")];
  }
  if (!isObject(response)) throw new Error(`${key}: response is not an object`);
  const content = response["content"];
  let result: ValidateFunction | "none" = "none";
  if (isObject(content)) {
    const media = content["application/json"] ?? content["text/markdown"];
    if (!isObject(media) || media["schema"] === undefined) throw new Error(`${key}: no schema`);
    const schema = rewrite({ ...child(media, "schema") });
    if (!isObject(schema)) throw new Error(`${key}: schema is not an object`);
    result = ajv.compile(schema);
  }
  cache.set(key, result);
  return result;
}

/** Throws when `body` is not what the contract allows for `method path` with `status`. */
export function assertContract(method: string, path: string, status: number, body: unknown): void {
  const operation = operations.find((candidate) => candidate.method === method && candidate.pattern.test(path));
  if (operation === undefined) throw new Error(`${method} ${path}: no operation in the contract`);
  let validate: ValidateFunction | "none";
  try {
    validate = responseSchema(operation, status);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "contract"}: ${JSON.stringify(body)}`, { cause: error });
  }
  if (validate === "none") {
    if (body !== null && body !== "") throw new Error(`${method} ${path} ${status}: expected no body`);
    return;
  }
  if (!validate(body)) {
    throw new Error(`${method} ${path} ${status}: response violates the contract: ${JSON.stringify(validate.errors?.slice(0, 5))}\n${JSON.stringify(body)}`);
  }
}
