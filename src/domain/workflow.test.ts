import { describe, expect, it } from "vitest";
import { DecodeError } from "../lib/decode.ts";
import {
  actionCatalogue,
  decodeRegistry,
  decodeWorkflowIndex,
  extractDescription,
  isSafeRelativePath,
  parseVersionsLock,
  versionFilePaths,
  workflowHash,
} from "./workflow.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("workflowHash", () => {
  it("matches the protocol test vector", () => {
    const hash = workflowHash([
      { path: "b/c.md", content: bytes("hello\n") },
      { path: "a.md", content: bytes("A") },
    ]);
    expect(hash).toBe("sha256:74b03859c40fa29d9596a87bb34f6ba21749578ffc4243434e2b413d5999f7eb");
  });

  it("sorts by UTF-8 bytes, not by UTF-16 code units", () => {
    const a = workflowHash([
      { path: "\u{1F600}.md", content: bytes("x") },
      { path: "Ａ.md", content: bytes("y") },
    ]);
    const b = workflowHash([
      { path: "Ａ.md", content: bytes("y") },
      { path: "\u{1F600}.md", content: bytes("x") },
    ]);
    expect(a).toBe(b);
  });
});

describe("extractDescription", () => {
  it("skips headings and blank lines and joins the first paragraph", () => {
    expect(extractDescription("\n# Title\n\n## Sub\n\nFirst line\nsecond line\n\nNext paragraph\n")).toBe("First line second line");
  });

  it("is empty without a paragraph", () => {
    expect(extractDescription("# Only a title\n")).toBe("");
  });
});

describe("parseVersionsLock", () => {
  it("reads lines and ignores comments and blanks", () => {
    const hash = `sha256:${"a".repeat(64)}`;
    const locks = parseVersionsLock(`# comment\n\ndeveloper/v1.0.0 ${hash}\n`);
    expect([...locks.entries()]).toEqual([["developer/v1.0.0", hash]]);
  });

  it("rejects malformed lines", () => {
    expect(() => parseVersionsLock("developer/v1.0.0 md5:abc\n")).toThrow(DecodeError);
  });
});

describe("decodeWorkflowIndex", () => {
  const valid = {
    actions: ["ask-human"],
    stages: [
      {
        id: "implement",
        instruction: "stages/implement.md",
        steps: [
          { id: "plan", type: "plan", instruction: "steps/plan.md" },
          { id: "lint", type: "task", depends_on: ["plan"], writes_code: true, instruction: "steps/lint.md", actions: ["run-lint"] },
          { id: "synthesis", type: "synthesis", instruction: "steps/synthesis.md", actions: ["review-diff"] },
        ],
      },
    ],
  };

  it("decodes a valid index and derives the file set", () => {
    const index = decodeWorkflowIndex(valid);
    expect(index.stages[0]?.steps[1]).toMatchObject({ depends_on: ["plan"], writes_code: true });
    expect(actionCatalogue(index)).toEqual(["ask-human", "review-diff", "run-lint"]);
    expect(versionFilePaths(index).sort()).toEqual([
      "README.md",
      "actions/ask-human.md",
      "actions/review-diff.md",
      "actions/run-lint.md",
      "index.yaml",
      "stages/implement.md",
      "steps/lint.md",
      "steps/plan.md",
      "steps/synthesis.md",
    ]);
  });

  it("rejects unknown keys, unsafe paths and stages without one synthesis", () => {
    expect(() => decodeWorkflowIndex({ ...valid, extra: 1 })).toThrow(/unknown key/);
    const unsafe = structuredClone(valid);
    unsafe.stages[0]!.instruction = "../x.md";
    expect(() => decodeWorkflowIndex(unsafe)).toThrow(/unsafe path/);
    const noSynthesis = structuredClone(valid);
    noSynthesis.stages[0]!.steps.pop();
    expect(() => decodeWorkflowIndex(noSynthesis)).toThrow(/exactly one synthesis/);
  });

  it("checks safe relative paths", () => {
    expect(isSafeRelativePath("steps/a.md")).toBe(true);
    expect(isSafeRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeRelativePath("a/../b.md")).toBe(false);
    expect(isSafeRelativePath("a//b.md")).toBe(false);
  });
});

describe("decodeRegistry", () => {
  it("rejects duplicate slugs and bad versions", () => {
    expect(decodeRegistry({ workflows: [{ slug: "dev", current: "v1.2.3" }] })).toEqual([{ slug: "dev", current: "v1.2.3" }]);
    expect(() => decodeRegistry({ workflows: [{ slug: "dev", current: "1.2.3" }] })).toThrow(DecodeError);
    expect(() =>
      decodeRegistry({
        workflows: [
          { slug: "dev", current: "v1.0.0" },
          { slug: "dev", current: "v1.0.1" },
        ],
      }),
    ).toThrow(/duplicate/);
  });
});
