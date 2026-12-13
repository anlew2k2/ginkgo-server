// Task dependency validation (FD3): same user, no self, acyclic, bounded length.
import { invalidRequest } from "./errors.ts";
import { MAX_TASK_DEPENDS_ON } from "./vocabulary.ts";
import { nodesOnCycles } from "../lib/toposort.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Normalises create/update input: null/undefined → []; dedupes; rejects oversize and bad ids. */
export function normalizeDependsOn(value: string[] | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  if (value.length > MAX_TASK_DEPENDS_ON) {
    throw invalidRequest(`depends_on may have at most ${MAX_TASK_DEPENDS_ON} ids`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    if (!UUID.test(raw)) throw invalidRequest(`depends_on id is not a uuid: ${raw}`);
    const id = raw.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Ensures `taskId` (or a new task with temp id) can take `dependsOn` given the user's existing edges.
 * `existing` maps task_id → depends_on for every task of the user that will remain after the write.
 */
export function assertAcyclicTaskDeps(existing: ReadonlyMap<string, readonly string[]>, taskId: string, dependsOn: readonly string[]): void {
  for (const dep of dependsOn) {
    if (dep === taskId) throw invalidRequest("a task cannot depend on itself");
    if (!existing.has(dep) && dep !== taskId) {
      // Caller must have verified existence; if the map lacks the dep, treat as unknown.
      throw invalidRequest(`depends_on task not found: ${dep}`);
    }
  }
  const graph = new Map<string, readonly string[]>();
  for (const [id, deps] of existing) graph.set(id, deps);
  graph.set(taskId, dependsOn);
  const cyclic = nodesOnCycles(graph);
  if (cyclic.length > 0) {
    throw invalidRequest("depends_on would create a cycle", { tasks: cyclic });
  }
}
