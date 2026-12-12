// Scenario helpers on top of the harness: users, workers, tasks, claims and completions.
import { expect } from "vitest";
import type { CallResult, Harness } from "./harness.ts";

export const SHA = (digit: string): string => digit.repeat(40);

export interface Actors {
  user: { userId: string; token: string };
  worker: { workerId: string; token: string };
}

export async function actors(h: Harness, name = "alice"): Promise<Actors> {
  const user = await h.createUser(name);
  const worker = await h.createWorker(user.userId, `${name}-worker`);
  return { user, worker };
}

export async function createTask(h: Harness, token: string, workflow = "simple", extra: Record<string, unknown> = {}): Promise<string> {
  const created = await h.call("POST", "/tasks", { token, body: { content: "# Build the thing\n\nDetails.", workflow, ...extra } });
  expect(created.status).toBe(201);
  return created.body.task_id as string;
}

export async function startTask(h: Harness, token: string, workflow = "simple"): Promise<{ taskId: string; runId: string }> {
  const taskId = await createTask(h, token, workflow);
  const started = await h.call("POST", `/tasks/${taskId}/start`, { token });
  expect(started.status).toBe(201);
  return { taskId, runId: started.body.run_id as string };
}

export async function claim(h: Harness, token: string, mode: "share" | "personal" = "personal"): Promise<CallResult["body"]> {
  const result = await h.call("POST", "/claims", { token, body: { mode } });
  if (result.status === 204) return null;
  expect(result.status).toBe(200);
  return result.body;
}

/** Claims and expects the given step. */
export async function claimStep(h: Harness, token: string, stepId: string): Promise<CallResult["body"]> {
  const work = await claim(h, token);
  expect(work?.kind).toBe("STEP");
  expect(work?.step?.step_id).toBe(stepId);
  return work;
}

export async function complete(h: Harness, token: string, attemptId: string, body: Record<string, unknown>): Promise<CallResult> {
  return h.call("POST", `/attempts/${attemptId}/complete`, {
    token,
    body: { workflow_version: "v1.0.0", result_md: "", ...body },
  });
}

export async function done(h: Harness, token: string, attemptId: string, extra: Record<string, unknown> = {}): Promise<CallResult["body"]> {
  const result = await complete(h, token, attemptId, { outcome: "DONE", result_md: `result of ${attemptId}`, ...extra });
  expect(result.status).toBe(200);
  return result.body;
}

export async function runDetail(h: Harness, token: string, runId: string): Promise<CallResult["body"]> {
  const result = await h.call("GET", `/runs/${runId}`, { token });
  expect(result.status).toBe(200);
  return result.body;
}

export function stepStatuses(detail: CallResult["body"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const stage of detail.stages) for (const step of stage.steps) out[step.step_id] = step.status;
  return out;
}

export function stepOf(detail: CallResult["body"], stepId: string): CallResult["body"] {
  for (const stage of detail.stages) for (const step of stage.steps) if (step.step_id === stepId) return step;
  throw new Error(`step ${stepId} not in run`);
}

export const REPO = "git@example.com:org/repo.git";

/** A single-repository workspace set. */
export const WORKSPACES = [{ repository: REPO, base_branch: "main", base_commit: SHA("1"), integration_branch: "feature/thing" }];

export const API_REPO = "git@example.com:acme/api.git";
export const WEB_REPO = "git@example.com:acme/web.git";

/** A two-repository workspace set: api at SHA 1, web at SHA a on another base branch. */
export const TWO_REPOS = [
  { repository: API_REPO, base_branch: "main", base_commit: SHA("1"), integration_branch: "feature/thing" },
  { repository: WEB_REPO, base_branch: "develop", base_commit: SHA("a"), integration_branch: "feature/thing" },
];

export async function recordIntent(h: Harness, token: string, attemptId: string, workspaces: unknown): Promise<CallResult> {
  return h.call("POST", `/attempts/${attemptId}/intents`, { token, body: { workspaces } });
}

/** Runs the intake stage of `simple`, its synthesis recording the integration-branch intent and the workspaces. */
export async function runIntakeWithWorkspace(h: Harness, token: string, workspaces: readonly object[] = WORKSPACES): Promise<void> {
  const plan = await claimStep(h, token, "intake.plan");
  await done(h, token, plan.attempt_id, { nodes: [] });
  const check = await claimStep(h, token, "intake.check");
  await done(h, token, check.attempt_id);
  const synthesis = await claimStep(h, token, "intake.synthesis");
  expect(synthesis.run.workspaces).toEqual([]);
  const intent = await recordIntent(h, token, synthesis.attempt_id, workspaces);
  expect(intent.status).toBe(200);
  await done(h, token, synthesis.attempt_id, { stage_result: "PASS", workspaces });
}
