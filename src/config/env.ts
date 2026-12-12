// Server configuration from the environment, validated at startup.

export interface ServerConfig {
  databaseUrl: string;
  /** Published workflow site the server fetches from, without trailing slash. */
  workflowsUrl: string;
  /** The same site as workers reach it (GET /meta `workflows_url`), without trailing slash; defaults to `workflowsUrl`. */
  workflowsPublicUrl: string;
  serverCommit: string;
  /** Allowed browser origins for /mcp; empty means none. */
  mcpAllowedOrigins: readonly string[];
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

function required(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value.length === 0) throw new ConfigError(`${name} is required`);
  return value;
}

function httpUrl(name: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    throw new ConfigError(`${name} is not a URL`, { cause: error });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ConfigError(`${name} must be http(s)`);
  return value.replace(/\/+$/, "");
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const databaseUrl = required(env, "DATABASE_URL");
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new ConfigError("DATABASE_URL must be a postgres:// URL");
  const workflowsUrl = httpUrl("GINKGO_WORKFLOWS_URL", required(env, "GINKGO_WORKFLOWS_URL"));
  // Optional: in docker compose the server reaches the site by service name, workers by a published port.
  const publicUrl = env["GINKGO_WORKFLOWS_PUBLIC_URL"]?.trim() ?? "";
  const workflowsPublicUrl = publicUrl.length === 0 ? workflowsUrl : httpUrl("GINKGO_WORKFLOWS_PUBLIC_URL", publicUrl);
  const commit = env["GINKGO_SERVER_COMMIT"]?.trim() || "dev";
  const origins = (env["GINKGO_MCP_ALLOWED_ORIGINS"] ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return { databaseUrl, workflowsUrl, workflowsPublicUrl, serverCommit: commit, mcpAllowedOrigins: origins };
}
