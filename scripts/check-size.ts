// Fails when a handwritten source, test, script or SQL file exceeds 512 physical lines.
// Generated files (`*.generated.ts`) are exempt.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LIMIT = 512;
const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "*.ts", "*.sql", "*.sh"], {
  encoding: "utf8",
});
const problems: string[] = [];
for (const file of listed.split("\n").filter((line) => line.length > 0)) {
  if (file.endsWith(".generated.ts")) continue;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue; // deleted but still in the index
  }
  const lines = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  if (lines > LIMIT) problems.push(`${file}: ${lines} lines (cap ${LIMIT})`);
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("size ok");
