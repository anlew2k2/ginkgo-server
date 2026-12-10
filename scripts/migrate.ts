// `pnpm migrate`: applies pending migrations to DATABASE_URL. Run before deploying; the server never migrates.
import { fileURLToPath } from "node:url";
import { createPool } from "../src/repositories/db.ts";
import { migrate } from "../src/repositories/migrations.ts";

const url = process.env["DATABASE_URL"];
if (url === undefined || url.length === 0) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const sql = createPool(url, { max: 1 });
try {
  const applied = await migrate(sql, fileURLToPath(new URL("../migrations", import.meta.url)));
  console.log(applied.length === 0 ? "schema up to date" : `applied versions: ${applied.join(", ")}`);
} finally {
  await sql.end({ timeout: 5 });
}
