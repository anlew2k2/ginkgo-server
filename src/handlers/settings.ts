// Shared settings (O11, X4) with optimistic versioning.
import { DEFAULT_LIMITS } from "../config/defaults.ts";
import { ApiError } from "../domain/errors.ts";
import type { SettingsUpdateInput } from "../domain/requests.ts";
import { ensureSettings, updateSettings } from "../repositories/settings.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { ok, transact } from "./transaction.ts";
import { settingsBody, type SettingsBody } from "./views.ts";

export async function getSettings(deps: HandlerDeps, user: UserCaller): Promise<SettingsBody> {
  return settingsBody(await ensureSettings(deps.sql, user.userId, DEFAULT_LIMITS));
}

export async function putSettings(deps: HandlerDeps, user: UserCaller, input: SettingsUpdateInput): Promise<SettingsBody> {
  return transact(deps, "settings", async (tx) => {
    await ensureSettings(tx, user.userId, DEFAULT_LIMITS);
    const updated = await updateSettings(tx, user.userId, input);
    if (updated === null) throw new ApiError("VERSION_CONFLICT", "settings changed since this version was read");
    return ok(settingsBody(updated));
  });
}
