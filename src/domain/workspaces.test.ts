import { describe, expect, it } from "vitest";
import { ApiError } from "./errors.ts";
import { checkDeliveredBranches, checkWorkspaceSet, sameWorkspaceSet } from "./workspaces.ts";

const API = { repository: "git@x:api.git", base_branch: "main", base_commit: "1".repeat(40), integration_branch: "feature/x" };
const WEB = { repository: "git@x:web.git", base_branch: "develop", base_commit: "2".repeat(40), integration_branch: "feature/x" };

function codeOf(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof ApiError ? error.code : "other";
  }
}

describe("checkWorkspaceSet", () => {
  it("accepts one to twenty distinct repositories sharing one integration branch", () => {
    expect(codeOf(() => checkWorkspaceSet([API]))).toBeNull();
    expect(codeOf(() => checkWorkspaceSet([API, WEB]))).toBeNull();
    const twenty = Array.from({ length: 20 }, (_, index) => ({ ...API, repository: `repo-${index}` }));
    expect(codeOf(() => checkWorkspaceSet(twenty))).toBeNull();
  });

  it("rejects empty or oversized sets, duplicates, mixed branches and engine branches", () => {
    expect(codeOf(() => checkWorkspaceSet([]))).toBe("INVALID_REQUEST");
    const many = Array.from({ length: 21 }, (_, index) => ({ ...API, repository: `repo-${index}` }));
    expect(codeOf(() => checkWorkspaceSet(many))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkWorkspaceSet([API, { ...API, base_branch: "other" }]))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkWorkspaceSet([API, { ...WEB, integration_branch: "feature/y" }]))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkWorkspaceSet([{ ...API, integration_branch: "ginkgo" }]))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkWorkspaceSet([{ ...API, integration_branch: "ginkgo/x" }]))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkWorkspaceSet([{ ...API, integration_branch: "ginkgo-x" }]))).toBeNull();
  });
});

describe("sameWorkspaceSet", () => {
  it("compares entry by entry in order", () => {
    expect(sameWorkspaceSet([API, WEB], [{ ...API }, { ...WEB }])).toBe(true);
    expect(sameWorkspaceSet([API, WEB], [WEB, API])).toBe(false);
    expect(sameWorkspaceSet([API], [API, WEB])).toBe(false);
    expect(sameWorkspaceSet([API], [{ ...API, base_commit: "3".repeat(40) }])).toBe(false);
  });
});

describe("checkDeliveredBranches", () => {
  const commit = "9".repeat(40);
  it("accepts repositories of the run on their integration branch", () => {
    expect(codeOf(() => checkDeliveredBranches([{ repository: WEB.repository, branch: "feature/x", commit }], [API, WEB]))).toBeNull();
  });

  it("rejects unknown repositories, duplicates and other branches", () => {
    expect(codeOf(() => checkDeliveredBranches([{ repository: "git@x:other.git", branch: "feature/x", commit }], [API, WEB]))).toBe("INVALID_REQUEST");
    const twice = [
      { repository: API.repository, branch: "feature/x", commit },
      { repository: API.repository, branch: "feature/x", commit },
    ];
    expect(codeOf(() => checkDeliveredBranches(twice, [API, WEB]))).toBe("INVALID_REQUEST");
    expect(codeOf(() => checkDeliveredBranches([{ repository: API.repository, branch: "main", commit }], [API, WEB]))).toBe("INVALID_REQUEST");
  });
});
