// Published workflow formats (docs/protocol.md §1): registry, versions.lock, version index.yaml, the version
// file set and its hash, and the README description. Decoders take already-parsed YAML values.
import { createHash } from "node:crypto";
import { asArray, asRecord, asString, DecodeError, type UnknownRecord } from "../lib/decode.ts";
import { nodesOnCycles } from "../lib/toposort.ts";

export const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const VERSION_PATTERN = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
export const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const STAGE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const STEP_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
const ACTION_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;

export interface RegistryEntry {
  slug: string;
  current: string;
}

export type DeclaredStepType = "plan" | "task" | "synthesis";

/**
 * Which agent session a step runs in (API 3.2), for the worker only: `continue` (the default) goes on in the run's
 * session so the agent keeps what it learned; `fresh` starts a session of its own, for a step that must judge
 * the run's work independently (a review). The server stores it with the index and does not act on it.
 */
export type StepSession = "continue" | "fresh";

export interface DeclaredStep {
  id: string;
  type: DeclaredStepType;
  instruction: string;
  depends_on: string[];
  actions: string[];
  /** Present only when `index.yaml` sets it. */
  session?: StepSession;
}

export interface DeclaredStage {
  id: string;
  instruction: string;
  steps: DeclaredStep[];
}

export interface WorkflowIndex {
  actions: string[];
  stages: DeclaredStage[];
}

export interface WorkflowFile {
  path: string;
  content: Uint8Array;
}

function onlyKeys(record: UnknownRecord, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new DecodeError(`${path}: unknown key ${JSON.stringify(key)}`);
  }
}

function matching(value: unknown, pattern: RegExp, path: string): string {
  const text = asString(value, path);
  if (!pattern.test(text)) throw new DecodeError(`${path}: ${JSON.stringify(text)} does not match ${pattern.source}`);
  return text;
}

function idList(value: unknown, pattern: RegExp, path: string): string[] {
  if (value === undefined || value === null) return [];
  return asArray(value, path).map((item, index) => matching(item, pattern, `${path}[${index}]`));
}

/** A path relative to the version folder: no absolute paths, no `..`, `/` separators only. */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 512 || path.startsWith("/") || path.includes("\\")) return false;
  return path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

function instructionPath(value: unknown, path: string): string {
  const text = asString(value, path);
  if (!isSafeRelativePath(text)) throw new DecodeError(`${path}: unsafe path ${JSON.stringify(text)}`);
  return text;
}

export function decodeRegistry(value: unknown): RegistryEntry[] {
  const root = asRecord(value, "index.yaml");
  const entries = asArray(root["workflows"], "index.yaml.workflows");
  const seen = new Set<string>();
  return entries.map((item, index) => {
    const path = `index.yaml.workflows[${index}]`;
    const entry = asRecord(item, path);
    const slug = matching(entry["slug"], SLUG_PATTERN, `${path}.slug`);
    const current = matching(entry["current"], VERSION_PATTERN, `${path}.current`);
    if (seen.has(slug)) throw new DecodeError(`${path}.slug: duplicate ${slug}`);
    seen.add(slug);
    return { slug, current };
  });
}

function decodeStep(value: unknown, path: string): DeclaredStep {
  const step = asRecord(value, path);
  // `writes_code` (API 2.0) is not a key any more (NG6): an index that still has it is a structure error.
  onlyKeys(step, ["id", "type", "instruction", "depends_on", "actions", "session"], path);
  const typeText = asString(step["type"], `${path}.type`);
  if (typeText !== "plan" && typeText !== "task" && typeText !== "synthesis") {
    throw new DecodeError(`${path}.type: unexpected ${JSON.stringify(typeText)}`);
  }
  const dependsOn = idList(step["depends_on"], STEP_ID_PATTERN, `${path}.depends_on`);
  if (typeText !== "task" && dependsOn.length > 0) throw new DecodeError(`${path}: depends_on is for task steps only`);
  const session = step["session"];
  if (session !== undefined && session !== "continue" && session !== "fresh") {
    throw new DecodeError(`${path}.session: unexpected ${JSON.stringify(session)} (continue or fresh)`);
  }
  return {
    id: matching(step["id"], STEP_ID_PATTERN, `${path}.id`),
    type: typeText,
    instruction: instructionPath(step["instruction"], `${path}.instruction`),
    depends_on: dependsOn,
    actions: idList(step["actions"], ACTION_ID_PATTERN, `${path}.actions`),
    ...(session === undefined ? {} : { session }),
  };
}

function decodeStage(value: unknown, path: string): DeclaredStage {
  const stage = asRecord(value, path);
  onlyKeys(stage, ["id", "instruction", "steps"], path);
  const steps = asArray(stage["steps"], `${path}.steps`).map((item, index) => decodeStep(item, `${path}.steps[${index}]`));
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) throw new DecodeError(`${path}: duplicate step id ${step.id}`);
    ids.add(step.id);
  }
  const plans = steps.filter((step) => step.type === "plan").length;
  const synthesis = steps.find((step) => step.type === "synthesis");
  const syntheses = steps.filter((step) => step.type === "synthesis").length;
  if (synthesis === undefined || syntheses !== 1 || plans > 1) {
    throw new DecodeError(`${path}: a stage needs exactly one synthesis and at most one plan`);
  }
  // Reserved local ids (protocol §6): `lock`, and the replan synthesis ids `<synthesis id>-<digits>`.
  const replanId = new RegExp(`^${synthesis.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9]+$`);
  for (const step of steps) {
    if (step.id === "lock" || replanId.test(step.id)) throw new DecodeError(`${path}: step id ${step.id} is reserved`);
  }
  for (const step of steps) {
    for (const dependency of step.depends_on) {
      const target = steps.find((candidate) => candidate.id === dependency);
      if (target === undefined || target.type === "synthesis") {
        throw new DecodeError(`${path}.${step.id}: depends_on ${dependency} is not a plan or task of the stage`);
      }
    }
  }
  const cyclic = nodesOnCycles(new Map(steps.map((step) => [step.id, step.depends_on])));
  if (cyclic.length > 0) throw new DecodeError(`${path}: depends_on forms a cycle: ${cyclic.join(", ")}`);
  return { id: matching(stage["id"], STAGE_ID_PATTERN, `${path}.id`), instruction: instructionPath(stage["instruction"], `${path}.instruction`), steps };
}

/** Decodes a version `index.yaml` (allowed keys only). */
export function decodeWorkflowIndex(value: unknown): WorkflowIndex {
  const root = asRecord(value, "index.yaml");
  onlyKeys(root, ["actions", "stages"], "index.yaml");
  const stages = asArray(root["stages"], "index.yaml.stages").map((item, index) => decodeStage(item, `index.yaml.stages[${index}]`));
  if (stages.length === 0) throw new DecodeError("index.yaml.stages: at least one stage is required");
  const stageIds = new Set<string>();
  for (const stage of stages) {
    if (stageIds.has(stage.id)) throw new DecodeError(`index.yaml.stages: duplicate stage id ${stage.id}`);
    stageIds.add(stage.id);
  }
  return { actions: idList(root["actions"], ACTION_ID_PATTERN, "index.yaml.actions"), stages };
}

/** The version's action catalogue: top-level actions plus every step's actions, sorted and unique. */
export function actionCatalogue(index: WorkflowIndex): string[] {
  const all = new Set<string>(index.actions);
  for (const stage of index.stages) for (const step of stage.steps) for (const action of step.actions) all.add(action);
  return [...all].toSorted();
}

/** Paths of the version file set (protocol §1), unique, in no particular order. */
export function versionFilePaths(index: WorkflowIndex): string[] {
  const paths = new Set<string>(["README.md", "index.yaml"]);
  for (const stage of index.stages) {
    paths.add(stage.instruction);
    for (const step of stage.steps) paths.add(step.instruction);
  }
  for (const action of actionCatalogue(index)) paths.add(`actions/${action}.md`);
  return [...paths];
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** `workflow_hash` of a file set: sha256 over `<path>\n<length>\n<content>\n` per file sorted by UTF-8 path bytes. */
export function workflowHash(files: readonly WorkflowFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].toSorted((a, b) => compareUtf8(a.path, b.path))) {
    hash.update(`${file.path}\n${file.content.byteLength}\n`, "utf8");
    hash.update(file.content);
    hash.update("\n", "utf8");
  }
  return `sha256:${hash.digest("hex")}`;
}

/** Parses `versions.lock` into `<slug>/<version>` → hash. Comment and blank lines are ignored. */
export function parseVersionsLock(text: string): Map<string, string> {
  const locks = new Map<string, string>();
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^([a-z][a-z0-9-]{0,31}\/v[0-9]+\.[0-9]+\.[0-9]+)\s+(sha256:[0-9a-f]{64})$/.exec(line);
    if (match === null) throw new DecodeError(`versions.lock line ${index + 1}: malformed`);
    locks.set(match[1] ?? "", match[2] ?? "");
  }
  return locks;
}

/** First paragraph of README.md: skip leading blank and heading lines, join lines until a blank line. */
export function extractDescription(readme: string): string {
  const lines = readme.replace(/\r\n/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = (lines[index] ?? "").trim();
    if (line.length > 0 && !line.startsWith("#")) break;
    index += 1;
  }
  const paragraph: string[] = [];
  while (index < lines.length) {
    const line = (lines[index] ?? "").trim();
    if (line.length === 0) break;
    paragraph.push(line);
    index += 1;
  }
  return paragraph.join(" ");
}

export function findStage(index: WorkflowIndex, stageIndex: number): DeclaredStage {
  const stage = index.stages[stageIndex];
  if (stage === undefined) throw new Error(`stage ${stageIndex} is not in the workflow index`);
  return stage;
}

export function declaredSynthesis(stage: DeclaredStage): DeclaredStep {
  const synthesis = stage.steps.find((step) => step.type === "synthesis");
  if (synthesis === undefined) throw new Error(`stage ${stage.id} has no synthesis`);
  return synthesis;
}
