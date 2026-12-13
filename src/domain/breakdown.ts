// Static breakdown guide for MCP/REST clients (FD2). Version bumps when sizing rules change.

export interface BreakdownSizeRule {
  size: "S" | "M" | "L" | "XL";
  definition: string;
  client_action: string;
}

export interface BreakdownGuide {
  version: string;
  summary: string;
  sizes: BreakdownSizeRule[];
  dependencies: string;
  workflows: string;
  content_hints: string;
}

export const BREAKDOWN_GUIDE: BreakdownGuide = {
  version: "1.0.0",
  summary:
    "Classify the user's brief as S, M, L or XL before creating tasks. Create one task for S/M when it fits one run; split L/XL into a DAG with depends_on. Confirm the proposed graph with the user when the split is non-trivial, then create_task and start_task for each node.",
  sizes: [
    {
      size: "S",
      definition: "A light change on an existing feature (bugfix, small tweak, docs, chore) that does not redesign the feature's flow.",
      client_action: "Create one developer task. Do not split.",
    },
    {
      size: "M",
      definition: "New work or a changed flow for a single feature, still within one repository and one coherent delivery.",
      client_action:
        "Usually one developer task. Split only when there is a clear seam (for example API contract then UI) and wire depends_on from the later task to the earlier one.",
    },
    {
      size: "L",
      definition: "New work or changed flows across several features, or a change that affects the design of the codebase in one repository.",
      client_action:
        "Split into S/M tasks. Prefer a design or shared-seam task first; feature tasks list that task in depends_on. Each child must be deliverable on its own after its dependencies.",
    },
    {
      size: "XL",
      definition: "New work or changed flows across multiple repositories or codebases.",
      client_action:
        "Split per repository into L-sized trees. Put cross-repo contract or API tasks first; implementers list those in depends_on. You may start_task the whole DAG at once; dependents stay WAITING_FOR_DEPS until contracts are DONE.",
    },
  ],
  dependencies:
    "depends_on is an array of task ids of the same user (max 32). Omit, null or [] means no dependencies. No self-reference and no cycles. start_task may be called on the whole DAG at once: a run stays WAITING_FOR_DEPS until every dependency's latest run is DONE; if a dependency FAILED or CANCELLED, the dependent run fails with DEPENDENCY_FAILED.",
  workflows:
    "Pick workflow from list_workflows. Prefer developer for software changes; product-owner when the user needs a PRD before coding; universal for unfamiliar work that has no role profile yet.",
  content_hints:
    "Task content is Markdown; first line is the title. State the goal, the repository (and origin URL when known), constraints, and out of scope. After a split, each task's content must stand alone for a worker that has not seen the parent brief.",
};

export function breakdownGuide(): BreakdownGuide {
  return BREAKDOWN_GUIDE;
}
