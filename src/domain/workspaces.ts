// Workspace-set rules (protocol §7a, §8; MR1–MR3, MR7). Pure: callers pass the run's state.
import type { WorkspaceRecord } from "./entities.ts";
import { invalidRequest } from "./errors.ts";
import type { BranchDeliveredInput, WorkspaceInput } from "./requests.ts";

/** Most repositories a run may have (H1); the contract's `WorkspaceSet.maxItems`. */
export const MAX_WORKSPACES = 20;

function isEngineBranch(branch: string): boolean {
  return branch === "ginkgo" || branch.startsWith("ginkgo/");
}

/**
 * Set rules of intents and `complete` (400 INVALID_REQUEST): 1 to 20 entries, every repository once (byte for byte),
 * one integration branch for all entries, never `ginkgo` or under `ginkgo/`.
 */
export function checkWorkspaceSet(set: readonly WorkspaceInput[]): void {
  if (set.length < 1 || set.length > MAX_WORKSPACES) throw invalidRequest(`workspaces must have 1 to ${MAX_WORKSPACES} entries`);
  const seen = new Set<string>();
  for (const workspace of set) {
    if (seen.has(workspace.repository)) throw invalidRequest(`repository ${workspace.repository} appears twice in workspaces`);
    seen.add(workspace.repository);
  }
  const branch = set[0]?.integration_branch ?? "";
  if (set.some((workspace) => workspace.integration_branch !== branch)) {
    throw invalidRequest("every entry of workspaces must name the same integration_branch");
  }
  if (isEngineBranch(branch)) throw invalidRequest("integration_branch may not be ginkgo or under ginkgo/");
}

function sameWorkspace(a: WorkspaceRecord, b: WorkspaceInput): boolean {
  return a.repository === b.repository && a.base_branch === b.base_branch && a.base_commit === b.base_commit && a.integration_branch === b.integration_branch;
}

/** Same entries in the same order (H3). */
export function sameWorkspaceSet(a: readonly WorkspaceRecord[], b: readonly WorkspaceInput[]): boolean {
  return (
    a.length === b.length &&
    a.every((workspace, index) => {
      const other = b[index];
      return other !== undefined && sameWorkspace(workspace, other);
    })
  );
}

/**
 * `git.branches_delivered` against the run's workspaces (400 INVALID_REQUEST): each repository belongs to the run
 * and appears once, and `branch` is its integration branch. The commit is not compared (A1, H9).
 */
export function checkDeliveredBranches(branches: readonly BranchDeliveredInput[], workspaces: readonly WorkspaceRecord[]): void {
  const byRepository = new Map(workspaces.map((workspace) => [workspace.repository, workspace]));
  const seen = new Set<string>();
  for (const delivered of branches) {
    const workspace = byRepository.get(delivered.repository);
    if (workspace === undefined) throw invalidRequest(`branches_delivered names ${delivered.repository}, which is not a repository of the run`);
    if (seen.has(delivered.repository)) throw invalidRequest(`repository ${delivered.repository} appears twice in branches_delivered`);
    seen.add(delivered.repository);
    if (delivered.branch !== workspace.integration_branch) {
      throw invalidRequest(`branches_delivered for ${delivered.repository} must name the integration branch ${workspace.integration_branch}`);
    }
  }
}
