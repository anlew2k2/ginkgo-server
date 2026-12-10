// Layering check for src/: allowed import directions between layers and no runtime import cycles.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const srcRoot = join(root, "src");

/** Layer -> layers it may import besides itself. `app` is the composition root (src/*.ts). */
const ALLOWED: Record<string, readonly string[]> = {
  lib: [],
  domain: ["lib"],
  config: ["domain", "lib"],
  repositories: ["config", "domain", "lib"],
  handlers: ["repositories", "config", "domain", "lib"],
  "transports/contract": ["domain", "lib"],
  "transports/rest": ["transports/contract", "handlers", "domain", "lib"],
  "transports/mcp": ["transports/contract", "handlers", "domain", "lib"],
  app: ["transports/rest", "transports/mcp", "transports/contract", "handlers", "repositories", "config", "domain", "lib"],
};

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

function layerOf(file: string): string {
  const parts = relative(srcRoot, file).split("/");
  if (parts.length === 1) return "app";
  if (parts[0] === "transports") return `transports/${parts[1] ?? ""}`;
  return parts[0] ?? "";
}

const files = walk(srcRoot);
const edges = new Map<string, string[]>();
const problems: string[] = [];
for (const file of files) {
  const text = readFileSync(file, "utf8");
  const runtime: string[] = [];
  for (const match of text.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+"(\.[^"]+)"/gms)) {
    const target = resolve(dirname(file), match[2] ?? "");
    if (!target.startsWith(srcRoot)) continue;
    const from = layerOf(file);
    const to = layerOf(target);
    if (!(from in ALLOWED)) problems.push(`unknown layer: ${relative(root, file)}`);
    if (to !== from && !(ALLOWED[from] ?? []).includes(to)) {
      problems.push(`layer: ${relative(root, file)} (${from}) imports ${relative(root, target)} (${to})`);
    }
    if (!match[1]) runtime.push(target);
  }
  edges.set(file, runtime);
}

const done = new Set<string>();
const stack: string[] = [];
function visit(file: string): void {
  const at = stack.indexOf(file);
  if (at >= 0) {
    problems.push(`cycle: ${[...stack.slice(at), file].map((f) => relative(root, f)).join(" -> ")}`);
    return;
  }
  if (done.has(file)) return;
  stack.push(file);
  for (const next of edges.get(file) ?? []) visit(next);
  stack.pop();
  done.add(file);
}
for (const file of files) visit(file);

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`imports ok: ${files.length} modules, layer directions respected, no cycles`);
