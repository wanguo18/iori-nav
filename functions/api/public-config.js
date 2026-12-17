// functions/api/public-config.js
import { jsonResponse } from '../_middleware';
import { getSettingsKeys, parseSettings } from '../lib/settings-parser';
import { getTurnstileConfig } from '../lib/turnstile';
import { resolveRuntimeEnv } from '../lib/storage-adapter';

/**
 * @summary Get public configuration settings
 * @route GET /api/public-config
 * @returns {Response} JSON response with public settings
 */
export async function onRequestGet({ env }) {
  const runtimeEnv = resolveRuntimeEnv(env);
  const submissionEnabled = String(runtimeEnv.ENABLE_PUBLIC_SUBMISSION) === 'true';
  const turnstileConfig = getTurnstileConfig(runtimeEnv);

  const aiRequestDelay = parseInt(runtimeEnv.AI_REQUEST_DELAY, 10);
  const validAiRequestDelay = !isNaN(aiRequestDelay) && aiRequestDelay > 0 ? aiRequestDelay : 1500;

  let layoutSettings = {};
  try {
    const keys = getSettingsKeys();
    const placeholders = keys.map(() => '?').join(',');
    const { results } = await runtimeEnv.NAV_DB
      .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
      .bind(...keys)
      .all();
    layoutSettings = parseSettings(results);
  } catch (e) {
    layoutSettings = parseSettings([]);
  }

  return jsonResponse({
    submissionEnabled,
    turnstileSiteKey: turnstileConfig.siteKey,
    aiRequestDelay: validAiRequestDelay,
    ...layoutSettings
  });
}
