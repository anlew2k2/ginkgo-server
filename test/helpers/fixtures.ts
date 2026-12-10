// The sample workflow site of test/fixtures/workflows/, its expected lock lines, and a static HTTP server for it.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { decodeWorkflowIndex, versionFilePaths, workflowHash } from "../../src/domain/workflow.ts";

export const FIXTURE_SITE = fileURLToPath(new URL("../fixtures/workflows", import.meta.url));

/** Hash of `<slug>/<version>` computed from the fixture files (protocol §1). */
export function fixtureHash(slug: string, version: string): string {
  const base = join(FIXTURE_SITE, slug, version);
  const parsed: unknown = parse(readFileSync(join(base, "index.yaml"), "utf8"));
  const index = decodeWorkflowIndex(parsed);
  return workflowHash(versionFilePaths(index).map((path) => ({ path, content: readFileSync(join(base, path)) })));
}

export interface StaticSite {
  url: string;
  /** Paths (relative to the site) answered with this body instead of the file, or with 404 when null. */
  overrides: Map<string, string | null>;
  requests: string[];
  close(): Promise<void>;
}

export async function serveFixtureSite(): Promise<StaticSite> {
  const overrides = new Map<string, string | null>();
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname).replace(/^\/+/, "");
    requests.push(path);
    const override = overrides.get(path);
    if (override !== undefined) {
      if (override === null) res.writeHead(404).end();
      else res.writeHead(200).end(override);
      return;
    }
    const file = normalize(join(FIXTURE_SITE, path));
    if (!file.startsWith(FIXTURE_SITE)) {
      res.writeHead(403).end();
      return;
    }
    try {
      res.writeHead(200).end(readFileSync(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("static server has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    overrides,
    requests,
    close: async () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
