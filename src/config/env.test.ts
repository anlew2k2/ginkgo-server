import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./env.ts";

const base = { DATABASE_URL: "postgres://ginkgo:ginkgo@localhost:5432/ginkgo", GINKGO_WORKFLOWS_URL: "http://workflows/" };

describe("loadConfig", () => {
  it("gives workers the fetch URL when no public workflows URL is set", () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({ workflowsUrl: "http://workflows", workflowsPublicUrl: "http://workflows", serverCommit: "dev" });
    expect(loadConfig({ ...base, GINKGO_WORKFLOWS_PUBLIC_URL: "  " }).workflowsPublicUrl).toBe("http://workflows");
  });

  it("uses GINKGO_WORKFLOWS_PUBLIC_URL for workers and keeps fetching from GINKGO_WORKFLOWS_URL", () => {
    const config = loadConfig({ ...base, GINKGO_WORKFLOWS_PUBLIC_URL: "http://localhost:4300//" });
    expect(config).toMatchObject({ workflowsUrl: "http://workflows", workflowsPublicUrl: "http://localhost:4300" });
  });

  it("rejects a public workflows URL that is not http(s)", () => {
    expect(() => loadConfig({ ...base, GINKGO_WORKFLOWS_PUBLIC_URL: "ftp://x" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, GINKGO_WORKFLOWS_PUBLIC_URL: "not a url" })).toThrow(ConfigError);
  });

  it("ignores the removed Vercel commit fallback", () => {
    expect(loadConfig({ ...base, VERCEL_GIT_COMMIT_SHA: "abc" }).serverCommit).toBe("dev");
    expect(loadConfig({ ...base, GINKGO_SERVER_COMMIT: "abc" }).serverCommit).toBe("abc");
  });
});
