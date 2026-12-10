// Shape rules of `complete` (protocol §8) and plan/replan node rules (protocol §6). Pure: callers pass the context.
import { nodesOnCycles } from "../lib/toposort.ts";
import { ApiError, invalidRequest } from "./errors.ts";
import type { CompletionInput, NodeInput } from "./requests.ts";
import type { AttemptKind, StepType } from "./vocabulary.ts";

export interface ShapeContext {
  kind: AttemptKind;
  stepType: StepType | null;
}

const MERGE_OUTCOMES = new Set(["DONE", "FAILED", "CANCELLED"]);

export function checkCompletionShape(body: CompletionInput, context: ShapeContext): void {
  if ((body.failure !== null) !== (body.outcome === "FAILED")) {
    throw invalidRequest("failure is required with outcome FAILED and only then");
  }
  if (context.kind === "MERGE") {
    if (body.nodes !== null || body.stage_result !== null || body.workspace !== null || body.git !== null) {
      throw invalidRequest("MERGE attempts accept only outcome, failure, usage, workflow_version and result_md");
    }
    if (!MERGE_OUTCOMES.has(body.outcome)) throw invalidRequest("MERGE attempts complete with DONE, FAILED or CANCELLED");
    return;
  }
  const type = context.stepType;
  if (body.nodes !== null && !((type === "plan" || type === "synthesis") && body.outcome === "DONE")) {
    throw invalidRequest("nodes are accepted only on a plan or synthesis with outcome DONE");
  }
  if (body.stage_result !== null && type !== "synthesis") throw invalidRequest("stage_result is accepted only on a synthesis");
  if (type === "synthesis" && body.outcome === "DONE") {
    const hasNodes = body.nodes !== null && body.nodes.length > 0;
    if (hasNodes === (body.stage_result !== null)) {
      throw invalidRequest("a synthesis DONE carries exactly one of non-empty nodes or stage_result");
    }
  }
  if (body.workspace !== null && type !== "synthesis") throw invalidRequest("workspace is accepted only on a synthesis");
}

export interface NodeContext {
  stageId: string;
  /** Local id of the stage's declared synthesis; `<id>-<digits>` is reserved for replans. */
  synthesisLocalId: string;
  /** Every step key of the run. */
  existingKeys: ReadonlySet<string>;
  /** Steps of the stage: local id and type. */
  stageSteps: ReadonlyArray<{ local_id: string; type: StepType }>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rejects reserved, duplicate and colliding ids, dependencies on unknown steps or on a synthesis, and cycles. */
export function checkNodes(nodes: readonly NodeInput[], context: NodeContext): void {
  const replanId = new RegExp(`^${escapeRegExp(context.synthesisLocalId)}-[0-9]+$`);
  const ids = new Set<string>();
  for (const node of nodes) {
    if (node.id === "lock" || replanId.test(node.id)) throw invalidRequest(`node id ${node.id} is reserved`);
    if (ids.has(node.id)) throw invalidRequest(`node id ${node.id} appears twice`);
    ids.add(node.id);
  }
  for (const node of nodes) {
    if (context.existingKeys.has(`${context.stageId}.${node.id}`)) {
      throw new ApiError("INVALID_STATE", `step ${context.stageId}.${node.id} already exists`);
    }
  }
  const stageTypes = new Map(context.stageSteps.map((step) => [step.local_id, step.type]));
  for (const node of nodes) {
    for (const dependency of node.depends_on) {
      if (ids.has(dependency)) continue;
      const type = stageTypes.get(dependency);
      if (type === undefined) throw invalidRequest(`node ${node.id} depends on unknown step ${dependency}`);
      if (type === "synthesis") throw invalidRequest(`node ${node.id} may not depend on synthesis ${dependency}`);
    }
  }
  // Existing steps never depend on new nodes, so only edges between new nodes can close a cycle.
  const cyclic = nodesOnCycles(new Map(nodes.map((node) => [node.id, node.depends_on.filter((dependency) => ids.has(dependency))])));
  if (cyclic.length > 0) throw invalidRequest(`node dependencies form a cycle: ${cyclic.join(", ")}`);
}
