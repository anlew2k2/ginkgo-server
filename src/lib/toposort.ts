// Cycle detection by Kahn's algorithm over a directed graph given as node -> nodes it depends on.

/**
 * Nodes left on a cycle (or depending on one), in input order; empty when the graph is acyclic. Edges to nodes not
 * in `dependencies` are ignored.
 */
export function nodesOnCycles(dependencies: ReadonlyMap<string, readonly string[]>): string[] {
  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [node, targets] of dependencies) {
    const inGraph = [...new Set(targets)].filter((target) => dependencies.has(target));
    remaining.set(node, inGraph.length);
    for (const target of inGraph) dependents.set(target, [...(dependents.get(target) ?? []), node]);
  }
  const ready = [...remaining].filter(([, count]) => count === 0).map(([node]) => node);
  while (ready.length > 0) {
    const node = ready.pop() ?? "";
    remaining.delete(node);
    for (const dependent of dependents.get(node) ?? []) {
      const count = (remaining.get(dependent) ?? 0) - 1;
      remaining.set(dependent, count);
      if (count === 0) ready.push(dependent);
    }
  }
  return [...dependencies.keys()].filter((node) => remaining.has(node));
}
