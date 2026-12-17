// functions/api/wallpaper.js
import { errorResponse, jsonResponse } from '../_middleware';
import { getSettingsKeys, parseSettings } from '../lib/settings-parser';
import { resolveWallpaperUrl } from '../lib/wallpaper-defaults';
import { resolveRuntimeEnv } from '../lib/storage-adapter';

export async function onRequestGet(context) {
  const env = resolveRuntimeEnv(context.env);

  try {
    const keys = getSettingsKeys();
    const placeholders = keys.map(() => '?').join(',');
    const { results } = await env.NAV_DB
      .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
      .bind(...keys)
      .all();

    const S = parseSettings(results || []);
    const wallpaperUrl = resolveWallpaperUrl(S.layout_custom_wallpaper, S.layout_card_style);

    return jsonResponse({
      code: 200,
      data: {
        url: wallpaperUrl || '',
        blur: Number(S.layout_bg_blur_intensity) || 0,
      },
    });
  } catch (e) {
    return errorResponse(`Failed to load wallpaper: ${e.message}`, 500);
  }
}
