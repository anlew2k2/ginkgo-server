// Shared settings per user with an optimistic version (O11).
import type { SettingsRecord } from "../domain/entities.ts";
import type { LimitsInput, SettingsUpdateInput } from "../domain/requests.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeSettings } from "./rows.ts";

/** Reads the settings row, creating it with `defaults` at version 1 when it does not exist yet. */
export async function ensureSettings(db: Db, userId: string, defaults: LimitsInput): Promise<SettingsRecord> {
  await db`insert into settings (user_id, version, step_attempts, infra_attempts, max_plan_steps, max_replans, step_timeout_minutes)
    values (${userId}, 1, ${defaults.step_attempts}, ${defaults.infra_attempts}, ${defaults.max_plan_steps}, ${defaults.max_replans},
      ${defaults.step_timeout_minutes})
    on conflict (user_id) do nothing`;
  const rows = await db<DbRow[]>`select * from settings where user_id = ${userId}`;
  const row = rows[0];
  if (row === undefined) throw new Error(`settings row of user ${userId} is missing after insert`);
  return decodeSettings(row);
}

/** Compare-and-set on `version`; null when the stored version differs. */
export async function updateSettings(db: Db, userId: string, input: SettingsUpdateInput): Promise<SettingsRecord | null> {
  const rows = await db<DbRow[]>`update settings set
      version = version + 1,
      step_attempts = ${input.step_attempts},
      infra_attempts = coalesce(${input.infra_attempts}::int, infra_attempts),
      max_plan_steps = ${input.max_plan_steps},
      max_replans = ${input.max_replans},
      step_timeout_minutes = ${input.step_timeout_minutes},
      notify_webhook_url = ${input.notify_webhook_url},
      updated_at = clock_timestamp()
    where user_id = ${userId} and version = ${input.version}
    returning *`;
  const row = rows[0];
  return row === undefined ? null : decodeSettings(row);
}

/** Webhook URLs of the given users that have one. */
export async function webhookUrls(db: Db, userIds: readonly string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const rows = await db<DbRow[]>`select user_id, notify_webhook_url from settings
    where user_id = any(${[...userIds]}::uuid[]) and notify_webhook_url is not null`;
  const urls = new Map<string, string>();
  for (const row of rows) {
    const userId = row["user_id"];
    const url = row["notify_webhook_url"];
    if (typeof userId === "string" && typeof url === "string") urls.set(userId, url);
  }
  return urls;
}
