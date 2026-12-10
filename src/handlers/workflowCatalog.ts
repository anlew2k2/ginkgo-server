// Workflow loading (protocol §1, WF16, WF17): the registry cached in memory for 60 s (stale copy on fetch failure),
// and versions verified against versions.lock and cached in `workflow_versions`.
import { parse as parseYaml } from "yaml";
import { REGISTRY_TTL_MS, WORKFLOW_FETCH_TIMEOUT_MS } from "../config/defaults.ts";
import { ApiError } from "../domain/errors.ts";
import {
  decodeRegistry,
  decodeWorkflowIndex,
  extractDescription,
  parseVersionsLock,
  versionFilePaths,
  workflowHash,
  type RegistryEntry,
} from "../domain/workflow.ts";
import type { Db } from "../repositories/db.ts";
import { findWorkflowVersion, storeWorkflowVersion, type WorkflowVersionRecord } from "../repositories/workflowVersions.ts";

export interface WorkflowCatalog {
  /** The registry; throws 503 WORKFLOWS_UNAVAILABLE when it cannot be read and no copy is cached. */
  registry(): Promise<RegistryEntry[]>;
  /** The cached version, loading and verifying it on first use; 503 WORKFLOWS_UNAVAILABLE on any failure. */
  ensureVersion(db: Db, slug: string, version: string): Promise<WorkflowVersionRecord>;
}

export interface CatalogOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  ttlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

function unavailable(message: string, cause: unknown): ApiError {
  return new ApiError("WORKFLOWS_UNAVAILABLE", message, { cause });
}

export function createWorkflowCatalog(options: CatalogOptions): WorkflowCatalog {
  const fetchImpl = options.fetch ?? fetch;
  const ttl = options.ttlMs ?? REGISTRY_TTL_MS;
  const timeout = options.timeoutMs ?? WORKFLOW_FETCH_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let cached: { entries: RegistryEntry[]; fetchedAt: number } | null = null;
  let inflight: Promise<RegistryEntry[]> | null = null;

  async function fetchBytes(path: string): Promise<Uint8Array> {
    const url = `${options.baseUrl}/${path}`;
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async function fetchText(path: string): Promise<string> {
    return new TextDecoder("utf-8", { fatal: true }).decode(await fetchBytes(path));
  }

  async function loadRegistry(): Promise<RegistryEntry[]> {
    const parsed: unknown = parseYaml(await fetchText("index.yaml"));
    return decodeRegistry(parsed);
  }

  async function registry(): Promise<RegistryEntry[]> {
    if (cached !== null && now() - cached.fetchedAt < ttl) return cached.entries;
    inflight ??= loadRegistry().finally(() => {
      inflight = null;
    });
    try {
      const entries = await inflight;
      cached = { entries, fetchedAt: now() };
      return entries;
    } catch (error) {
      if (cached !== null) return cached.entries;
      throw unavailable("the workflow registry is unavailable", error);
    }
  }

  async function loadVersion(slug: string, version: string): Promise<WorkflowVersionRecord> {
    const locks = parseVersionsLock(await fetchText("versions.lock"));
    const expected = locks.get(`${slug}/${version}`);
    if (expected === undefined) throw new Error(`versions.lock has no line for ${slug}/${version}`);
    const base = `${slug}/${version}`;
    const indexBytes = await fetchBytes(`${base}/index.yaml`);
    const parsed: unknown = parseYaml(new TextDecoder("utf-8", { fatal: true }).decode(indexBytes));
    const index = decodeWorkflowIndex(parsed);
    const paths = versionFilePaths(index).filter((path) => path !== "index.yaml");
    const files = await Promise.all(paths.map(async (path) => ({ path, content: await fetchBytes(`${base}/${path}`) })));
    files.push({ path: "index.yaml", content: indexBytes });
    const hash = workflowHash(files);
    if (hash !== expected) throw new Error(`hash of ${slug}/${version} is ${hash}, versions.lock has ${expected}`);
    const readme = files.find((file) => file.path === "README.md");
    const description = readme === undefined ? "" : extractDescription(new TextDecoder().decode(readme.content));
    return { slug, version, hash, description, index };
  }

  async function ensureVersion(db: Db, slug: string, version: string): Promise<WorkflowVersionRecord> {
    const stored = await findWorkflowVersion(db, slug, version);
    if (stored !== null) return stored;
    let loaded: WorkflowVersionRecord;
    try {
      loaded = await loadVersion(slug, version);
    } catch (error) {
      console.warn(`workflow ${slug}/${version} unavailable: ${error instanceof Error ? error.message : "unknown error"}`);
      throw unavailable(`workflow ${slug}/${version} is unavailable`, error);
    }
    return storeWorkflowVersion(db, loaded);
  }

  return { registry, ensureVersion };
}
