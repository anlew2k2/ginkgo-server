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
  version: "2.1.0",
  summary:
    "Classify the user's brief top-down (XL, then L, then M, then S) and never size it down while a criterion of a larger size holds. S and M are one task each and never split. Splits go one level at a time: XL into L tasks only, L into M/S tasks only; never XL straight into M/S and never mixed child sizes. Confirm a non-trivial split with the user, create the tasks, and call start_task only on a leaf DAG: tasks that will not be split again.",
  sizes: [
    {
      size: "S",
      definition:
        "One repository; a light change to existing behaviour (bugfix, small tweak, docs, chore) of at most 2 slices and about 200 production lines, with low risk: no schema, migration, auth, concurrency, data-integrity or public-contract change.",
      client_action: "Create one developer task. Do not split.",
    },
    {
      size: "M",
      definition: "One repository and one coherent delivery: 1 to 7 slices, at most one high-risk area and at most one migration, beyond the limits of S.",
      client_action:
        "Create one developer task. Do not split. If the work has a hard seam that must be delivered separately (for example a contract that another delivery consumes), it is L: reclassify it before splitting.",
    },
    {
      size: "L",
      definition:
        "One repository with at least 2 independent delivery streams, a design seam that touches at least 2 streams, more than 7 slices, or an M with a hard seam that must be delivered separately.",
      client_action:
        "Must split into 2-6 (at most 8) M/S tasks, never L or XL children. Put the prefactor or shared-seam task at the root and keep the DAG shallow and wide (critical path of at most 3 tasks); branches that do not touch the same hot files must not depend on each other, so they can run in parallel. Each child brief stands alone: repository, base, acceptance criteria, verification tier and the artifacts it takes from its dependencies, without the parent's internal detail. A single child is valid only for a small L branch of an XL tree.",
    },
    {
      size: "XL",
      definition:
        "At least 2 repositories to change, or one repository with at least 2 independently accepted L-sized epics (or an estimate of 9 or more M/S tasks).",
      client_action:
        "Must split into 2-8 L tasks, never straight into M/S; if a branch is not L-sized, merge scopes or size the parent down to L. Each L brief holds only its repository or epic scope, goal, the contract it owns or consumes, epic-level acceptance criteria, out of scope, and depends_on with contracts first; never M/S lists, slices, schemas or internal design. Split dependent L tasks lazily: only after the L tasks they depend on are DONE. A multi-repository XL is split by the client with this guide; a single-repository XL may first run a define-only task that reads the repository.",
    },
  ],
  dependencies:
    "depends_on is an array of task ids of the same user (max 32). Omit, null or [] means no dependencies. No self-reference and no cycles. A started run stays WAITING_FOR_DEPS until every dependency's latest run is DONE; if a dependency FAILED or CANCELLED, the dependent run fails with DEPENDENCY_FAILED. DONE means the dependency delivered, not that its code reached the base branch: a developer run ends with an open pull request. The dependent run reads each dependency's result (upstream.md, API 3.3) and decides its base: the merged base, a stacked branch on the open pull request, or asking to wait for the merge. A task that is split closes DONE at the end of define, which would release its dependents before any child has run, so start_task on the whole DAG at once only when it is a leaf DAG that is fully split. Never start_task a task that depends on a task not yet through define: keep it unstarted (update_task is refused while it has an active run), wait for that task to finish define, create its children, update_task the dependent's depends_on to the children's sinks (or to a verified contract task), then start_task.",
  workflows:
    "Pick workflow from list_workflows. Prefer developer for software changes; product-owner when the user needs a PRD before coding; universal for unfamiliar work that has no role profile yet.",
  content_hints:
    "Task content is Markdown; first line is the title. State the goal, the repository (and origin URL when known), constraints, and out of scope. After a split, each task's content must stand alone for a worker that has not seen the parent brief.",
};

export function breakdownGuide(): BreakdownGuide {
  return BREAKDOWN_GUIDE;
}
