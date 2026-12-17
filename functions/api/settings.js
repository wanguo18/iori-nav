// functions/api/settings.js
import { isAdminAuthenticated, errorResponse, jsonResponse, markHomeCacheDirty } from '../_middleware';
import { getSettingsKeys, normalizeSettingValueForStorage } from '../lib/settings-parser';
import { sanitizeUrl } from '../lib/utils';
import { validateOpaqueText } from '../lib/validators';
import { resolveRuntimeEnv } from '../lib/storage-adapter';

const LAYOUT_SETTING_KEYS = new Set(getSettingsKeys());
const AI_SETTING_KEYS = new Set(['provider', 'apiKey', 'baseUrl', 'model']);
const WEBDAV_SETTING_KEYS = new Set(['webdav_url', 'webdav_username', 'webdav_password', 'webdav_dir']);
const IGNORED_SETTING_KEYS = new Set(['has_api_key', 'debug_api_key_info', 'has_webdav_password']);
const ALLOWED_PROVIDERS = new Set(['workers-ai', 'gemini', 'openai']);

const SETTINGS_READ_KEYS_JSON = JSON.stringify([
  ...LAYOUT_SETTING_KEYS,
  ...AI_SETTING_KEYS,
  ...WEBDAV_SETTING_KEYS,
]);

function normalizeWebdavSettingValue(key, value) {
  const rawText = String(value ?? '');
  const text = key === 'webdav_password' ? rawText : rawText.trim();

  if (key === 'webdav_url') {
    if (!text) return { ok: true, value: '' };
    const safeUrl = sanitizeUrl(text);
    if (!safeUrl) return { ok: false, message: 'Invalid webdav_url' };

    const parsed = new URL(safeUrl);
    if (parsed.protocol !== 'https:') {
      return { ok: false, message: 'webdav_url must use HTTPS' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, message: 'webdav_url must not contain credentials' };
    }

    return { ok: true, value: safeUrl };
  }

  if (key === 'webdav_dir') {
    if (!validateOpaqueText(text, 200).ok) {
      return { ok: false, message: 'Invalid webdav_dir' };
    }
    if (text.includes('\\')) {
      return { ok: false, message: 'Invalid webdav_dir' };
    }
    if (/%(?:2f|5c)/i.test(text)) {
      return { ok: false, message: 'Invalid webdav_dir' };
    }
    if (text.split('/').some(segment => segment.trim() === '..')) {
      return { ok: false, message: 'Invalid webdav_dir' };
    }
    return { ok: true, value: text };
  }

  if (key === 'webdav_username') {
    if (!validateOpaqueText(text, 256).ok) {
      return { ok: false, message: 'Invalid webdav_username' };
    }
    return { ok: true, value: text };
  }

  if (key === 'webdav_password') {
    const normalized = validateOpaqueText(rawText, 512);
    if (!normalized.ok) {
      return { ok: false, message: 'Invalid webdav_password' };
    }
    return { ok: true, value: normalized.value };
  }

  return { ok: false, message: `Unknown setting key: ${key}` };
}

function normalizeAiSettingValue(key, value) {
  const text = String(value ?? '').trim();

  if (key === 'provider') {
    return ALLOWED_PROVIDERS.has(text)
      ? { ok: true, value: text }
      : { ok: false, message: 'Invalid provider' };
  }

  if (key === 'baseUrl') {
    if (!text) return { ok: true, value: '' };
    const safeUrl = sanitizeUrl(text);
    return safeUrl
      ? { ok: true, value: safeUrl.replace(/\/+$/, '') }
      : { ok: false, message: 'Invalid baseUrl' };
  }

  if (key === 'model') {
    if (!validateOpaqueText(text, 200).ok) {
      return { ok: false, message: 'Invalid model' };
    }
    return { ok: true, value: text };
  }

  if (key === 'apiKey') {
    if (!validateOpaqueText(text, 4096).ok) {
      return { ok: false, message: 'Invalid apiKey' };
    }
    return { ok: true, value: text };
  }

  return { ok: false, message: `Unknown setting key: ${key}` };
}

export async function onRequestGet(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);

  if (!(await isAdminAuthenticated(request, env))) {
    return errorResponse('Unauthorized', 401);
  }

  try {
    const { results } = await env.NAV_DB
      .prepare('SELECT key, value FROM settings WHERE key IN (SELECT value FROM json_each(?))')
      .bind(SETTINGS_READ_KEYS_JSON)
      .all();

    const settings = {};
    if (results) {
      results.forEach(row => {
        if (!LAYOUT_SETTING_KEYS.has(row.key) && !AI_SETTING_KEYS.has(row.key) && !WEBDAV_SETTING_KEYS.has(row.key)) {
          return;
        }

        if (row.key === 'apiKey' || row.key === 'webdav_password') {
          if (row.value && row.value.length > 0) {
            settings[row.key === 'apiKey' ? 'has_api_key' : 'has_webdav_password'] = true;
          } else {
            settings[row.key === 'apiKey' ? 'has_api_key' : 'has_webdav_password'] = false;
          }
        } else {
          settings[row.key] = row.value;
        }
      });
    }

    return jsonResponse({
      code: 200,
      data: settings
    });
  } catch (e) {
    if (e.message && e.message.includes('no such table')) {
      return jsonResponse({
        code: 200,
        data: {}
      });
    }
    return errorResponse(`Failed to fetch settings: ${e.message}`, 500);
  }
}

export async function onRequestPost(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);

  if (!(await isAdminAuthenticated(request, env))) {
    return errorResponse('Unauthorized', 401);
  }

  try {
    const body = await request.json();
    const settings = body;

    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return errorResponse('Invalid settings data', 400);
    }

    const normalizedEntries = [];
    for (const [key, value] of Object.entries(settings)) {
      if (IGNORED_SETTING_KEYS.has(key)) continue;

      if (key === 'apiKey' || key === 'webdav_password') {
        if (value === null) {
          normalizedEntries.push([key, '']);
          continue;
        }
        if (String(value ?? '') === '') {
          continue;
        }
      }

      let normalized;
      if (LAYOUT_SETTING_KEYS.has(key)) {
        normalized = normalizeSettingValueForStorage(key, value);
      } else if (AI_SETTING_KEYS.has(key)) {
        normalized = normalizeAiSettingValue(key, value);
      } else if (WEBDAV_SETTING_KEYS.has(key)) {
        normalized = normalizeWebdavSettingValue(key, value);
      } else {
        return errorResponse(`Invalid setting key: ${key}`, 400);
      }

      if (!normalized.ok) {
        return errorResponse(normalized.message, 400);
      }

      normalizedEntries.push([key, normalized.value]);
    }

    let changedEntries = normalizedEntries;
    if (normalizedEntries.length > 0) {
      const keys = normalizedEntries.map(([key]) => key);
      const placeholders = keys.map(() => '?').join(',');
      const { results = [] } = await env.NAV_DB
        .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
        .bind(...keys)
        .all();
      const existingSettings = new Map(results.map(row => [row.key, row.value]));

      changedEntries = normalizedEntries.filter(([key, value]) => existingSettings.get(key) !== value);
    }

    if (changedEntries.length > 0) {
      const stmt = env.NAV_DB.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
      await env.NAV_DB.batch(changedEntries.map(([key, value]) => stmt.bind(key, value)));
    }

    const touchesRenderedSettings = normalizedEntries.some(
      ([key]) => !WEBDAV_SETTING_KEYS.has(key) && !AI_SETTING_KEYS.has(key)
    );

    if (touchesRenderedSettings) {
      await markHomeCacheDirty(env, 'all');
    }

    return jsonResponse({
      code: 200,
      message: 'Settings saved'
    });
  } catch (e) {
    return errorResponse(`Failed to save settings: ${e.message}`, 500);
  }
}
```[cite: 12]

---

### 2. 替换 `functions/api/config/index.js`

```javascript
// functions/api/config/index.js
import { isAdminAuthenticated, errorResponse, jsonResponse, normalizeSortOrder, markHomeCacheDirty } from '../../_middleware';
import { escapeLikePattern, buildFaviconUrl, normalizeUrlKey, parsePagination } from '../../lib/utils';
import { findSitesByUrlKeys, isSiteUrlConflict, normalizeStoredBookmarkUrl } from '../../lib/site-url';
import { normalizeBookmarkDesc, normalizeBookmarkLogo, normalizeBookmarkName } from '../../lib/validators';
import { resolveRuntimeEnv } from '../../lib/storage-adapter';

const MAX_CONFIG_SEARCH_KEYWORD_LENGTH = 100;
const MAX_PUBLIC_PAGE_SIZE = 200;
const MAX_ADMIN_PAGE_SIZE = 10000;

export async function onRequestGet(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);

  const url = new URL(request.url);
  const catalog = url.searchParams.get('catalog');
  const catalogId = url.searchParams.get('catalogId');
  const keyword = (url.searchParams.get('keyword') || '').trim();

  if (keyword.length > MAX_CONFIG_SEARCH_KEYWORD_LENGTH) {
    return errorResponse(`搜索关键词不能超过 ${MAX_CONFIG_SEARCH_KEYWORD_LENGTH} 个字符`, 400);
  }

  const isAuthenticated = await isAdminAuthenticated(request, env);
  const includePrivate = isAuthenticated ? 1 : 0;
  const maxPageSize = isAuthenticated ? MAX_ADMIN_PAGE_SIZE : MAX_PUBLIC_PAGE_SIZE;
  const { page, pageSize, offset } = parsePagination(url.searchParams, { maxPageSize });

  try {
    let queryBase = `FROM sites s WHERE (s.is_private = 0 OR ? = 1)`;
    let queryBindParams = [includePrivate];

    if (catalogId) {
      queryBase += ` AND s.catelog_id = ?`;
      queryBindParams.push(catalogId);
    } else if (catalog) {
      queryBase += ` AND s.catelog_name = ?`;
      queryBindParams.push(catalog);
    }

    if (keyword) {
      const escaped = escapeLikePattern(keyword);
      queryBase += ` AND (name LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR catelog_name LIKE ? ESCAPE '\\' OR s.desc LIKE ? ESCAPE '\\')`;
      queryBindParams.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
    }

    const query = `SELECT id, name, url, logo, desc, catelog_id, catelog_name, sort_order, is_private,
      create_time, update_time ${queryBase} ORDER BY sort_order ASC, create_time DESC LIMIT ? OFFSET ?`;
    const countQuery = `SELECT COUNT(*) as total ${queryBase}`;

    const fullBindParams = [...queryBindParams, pageSize, offset];
    const [{ results }, countResult] = await Promise.all([
      env.NAV_DB.prepare(query).bind(...fullBindParams).all(),
      env.NAV_DB.prepare(countQuery).bind(...queryBindParams).first(),
    ]);
    const total = countResult ? countResult.total : 0;

    return jsonResponse({
      code: 200,
      data: results,
      total,
      page,
      pageSize
    });
  } catch (e) {
    return errorResponse(`Failed to fetch config data: ${e.message}`, 500);
  }
}

export async function onRequestPost(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);

  if (!(await isAdminAuthenticated(request, env))) {
    return errorResponse('Unauthorized', 401);
  }

  try {
    const config = await request.json();
    const { name, url, logo, desc, catelogId, sort_order, is_private } = config;
    const iconAPI = env.ICON_API || 'https://faviconsnap.com/api/favicon?url=';

    const nameResult = normalizeBookmarkName(name);
    if (!nameResult.ok) return errorResponse(nameResult.message, 400);

    const urlResult = normalizeStoredBookmarkUrl(url);
    if (!urlResult.ok) return errorResponse(urlResult.message, 400);

    const logoResult = normalizeBookmarkLogo(logo, { nullIfEmpty: true });
    if (!logoResult.ok) return errorResponse(logoResult.message, 400);

    const descResult = normalizeBookmarkDesc(desc, { nullIfEmpty: true });
    if (!descResult.ok) return errorResponse(descResult.message, 400);

    const sanitizedName = nameResult.value;
    const sanitizedUrl = urlResult.value;
    let sanitizedLogo = logoResult.value;
    const sanitizedDesc = descResult.value;
    const sortOrderValue = normalizeSortOrder(sort_order);
    const isPrivateValue = is_private ? 1 : 0;

    if (!catelogId) {
      return errorResponse('Catelog is required', 400);
    }

    const urlKey = normalizeUrlKey(sanitizedUrl);
    const matches = await findSitesByUrlKeys(env.NAV_DB, [urlKey]);
    if (matches.has(urlKey)) {
      return errorResponse('该 URL 已存在，请勿重复添加', 409);
    }

    sanitizedLogo = buildFaviconUrl(sanitizedUrl, sanitizedLogo, iconAPI);
    const categoryResult = await env.NAV_DB.prepare('SELECT id FROM category WHERE id = ?').bind(catelogId).first();

    if (!categoryResult) {
      return errorResponse(`Category not found.`, 400);
    }

    const insert = await env.NAV_DB.prepare(`
      INSERT INTO sites (name, url, logo, desc, catelog_id, catelog_name, sort_order, is_private, url_key)
      SELECT ?, ?, ?, ?, id, catelog, ?, MAX(?, COALESCE(is_private, 0)), ?
      FROM category WHERE id = ?
    `).bind(sanitizedName, sanitizedUrl, sanitizedLogo, sanitizedDesc, sortOrderValue,
      isPrivateValue, urlKey, catelogId).run();
    if (insert.meta?.changes === 0) return errorResponse('Category not found or changed.', 409);

    await markHomeCacheDirty(env, 'all');

    return jsonResponse({
      code: 201,
      message: 'Config created successfully',
      insert
    }, 201);
  } catch (e) {
    if (isSiteUrlConflict(e)) return errorResponse('该 URL 已存在，请勿重复添加', 409);
    return errorResponse(`Failed to create config: ${e.message}`, 500);
  }
}
```[cite: 13]

---

### 3. 替换 `functions/api/sync/bookmarks.js`

```javascript
// functions/api/sync/bookmarks.js
import { errorResponse, jsonResponse, markHomeCacheDirty, getGraphCacheGeneration } from '../../_middleware';
import { IMPORT_BODY_MAX_BYTES, INPUT_LIMITS } from '../../lib/validators';
import { digestSyncValue, getBookmarkSyncClient } from '../../lib/bookmark-sync-auth';
import { normalizeSyncSnapshot, buildBookmarkSyncPlan, publicSyncPlan, syncError, syncFolderScopeId, restoreSyncProjectRoots } from '../../lib/bookmark-sync-model';
import { readBookmarkSyncPlanData, buildBookmarkSyncStatements, syncPlanReadStatements, syncPlanDataFromResults } from '../../lib/bookmark-sync-store';
import { buildSyncProjectState, checkLegacyUrlMatching, readBootstrapCategories } from '../../lib/bookmark-sync-project';
import { buildTwoWaySyncPlan } from '../../lib/bookmark-sync-two-way';
import { buildTwoWaySyncStatements } from '../../lib/bookmark-sync-two-way-store';
import { buildSyncWriteGuards, buildSyncScopeLimitGuard, SYNC_DELETE_GUARD_ERROR, SYNC_SCOPE_LIMIT_ERROR } from '../../lib/bookmark-sync-delete-guard';
import { preserveInitialSyncRoots } from '../../lib/bookmark-sync-folder-store';
import { isSiteUrlConflict } from '../../lib/site-url';
import { resolveRuntimeEnv } from '../../lib/storage-adapter';

const DELETE_GUARD_ERROR_PATTERN = new RegExp(`(?:^|:\\s*)${SYNC_DELETE_GUARD_ERROR}(?=:|\\s|$)`);

async function readBody(request) {
  if (!request.body) throw syncError('缺少同步数据');
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > IMPORT_BODY_MAX_BYTES) {
        await reader.cancel();
        throw syncError('同步数据不能超过 10MB', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw syncError('同步数据必须是有效 JSON'); }
}

export async function onRequestPost(context) {
  const { request, data = {} } = context;
  const env = resolveRuntimeEnv(context.env);
  let lease = null;
  let client = null;
  try {
    client = data.bookmarkSyncClient || await getBookmarkSyncClient(request, env);
    if (!client) return errorResponse('授权码无效或连接已撤销', 401);
    const body = await readBody(request);
    if (!body || !['preview', 'apply', 'project', 'categories', 'version'].includes(body.mode)) throw syncError('同步操作无效');
    const isTwoWay = body.version === 2;
    if (body.mode === 'version') {
      if (!isTwoWay) throw syncError('同步操作无效');
      const projectVersion = await getGraphCacheGeneration(env);
      if (projectVersion === null) throw syncError('无法读取站点数据版本，请稍后重试', 503);
      return jsonResponse({ code: 200, data: { projectVersion } });
    }
    if (body.mode === 'categories') {
      if (!isTwoWay) throw syncError('同步操作无效');
      if (client.source_id) throw syncError('此授权码已绑定同步范围，请在后台创建新的连接', 409);
      return jsonResponse({ code: 200, data: await readBootstrapCategories(env.NAV_DB, body.categoryIds) });
    }
    if (body.newBookmarksPrivate !== undefined && typeof body.newBookmarksPrivate !== 'boolean') {
      throw syncError('新同步书签的私密选项必须是布尔值');
    }
    const newBookmarksPrivate = !isTwoWay || body.newBookmarksPrivate !== false;
    if (body.mode === 'project' && !isTwoWay) throw syncError('同步操作无效');
    const normalized = normalizeSyncSnapshot(body.snapshot);
    const snapshot = isTwoWay ? restoreSyncProjectRoots(client, normalized) : normalized;
    if (snapshot.projectRoots && !isTwoWay) throw syncError('站点分类关联需要双向同步');
    const digest = await digestSyncValue(JSON.stringify(body.snapshot));
    if (body.mode === 'apply') {
      if (!Number.isInteger(body.revision) || body.revision !== client.revision || body.digest !== digest) {
        throw syncError('书签或同步状态已变化，请重新预览', 409);
      }
      lease = crypto.randomUUID();
      const lock = await env.NAV_DB.prepare(`UPDATE bookmark_sync_clients SET lock_token = ?, lock_until = unixepoch() + 60
        WHERE id = ? AND token_hash = ? AND revision = ? AND lock_until < unixepoch()
          AND NOT EXISTS (SELECT 1 FROM bookmark_sync_clients active WHERE active.lock_until >= unixepoch())`)
        .bind(lease, client.id, client.token_hash, client.revision).run();
      if (!lock.meta.changes) throw syncError('另一轮同步正在进行，请稍后重试', 409);
    }
    const projectVersion = body.mode === 'project' ? await getGraphCacheGeneration(env) : undefined;
    if (projectVersion === null) throw syncError('无法读取站点数据版本，请稍后重试', 503);
    const planData = await readBookmarkSyncPlanData(env.NAV_DB, isTwoWay ? client : undefined, snapshot);
    const project = isTwoWay ? await buildSyncProjectState(client, snapshot, planData) : null;
    if (body.mode === 'project') {
      if (body.stableUrlMatchingSupported !== true) checkLegacyUrlMatching(body.snapshot, project, planData.siteUrls);
      return jsonResponse({ code: 200, data: { ...project, projectVersion } });
    }
    if (isTwoWay && body.projectDigest !== project.digest) throw syncError('项目书签已变化，请重新预览', 409);
    const plan = isTwoWay ? buildTwoWaySyncPlan(client, snapshot, planData, body.ignoreIds, newBookmarksPrivate, body.downloaded,
      body.mode === 'preview' ? body.updatingFolderIds : undefined, body.matchUpdates)
      : buildBookmarkSyncPlan(client, snapshot, planData.categories, planData.sites, planData.mappings);
    if (body.mode === 'preview') return jsonResponse({ code: 200, data: {
      ...publicSyncPlan(plan, client.revision, digest),
      ...(isTwoWay && client.folder_id?.startsWith('pending:') ? { hasChanges: true } : {}),
      ...(isTwoWay ? { projectDigest: project.digest, newBookmarksPrivate, downloadsSupported: true } : {}),
    } });

    const confirmed = body.confirmDeletions ?? [];
    if (!Array.isArray(confirmed) || confirmed.length > 12000 || confirmed.some(value => typeof value !== 'string')) {
      throw syncError('删除确认列表无效');
    }
    const pending = new Set(plan.pendingDeletions.map(item => item.id));
    if (confirmed.some(value => !pending.has(value))) throw syncError('待删除书签已变化，请重新预览', 409);
    const guards = buildSyncWriteGuards(env.NAV_DB, client, planData, lease);
    const readStatements = isTwoWay ? syncPlanReadStatements(env.NAV_DB, planData.readScope) : [];
    const buildStatements = isTwoWay ? buildTwoWaySyncStatements : buildBookmarkSyncStatements;
    const { statements, hasMore } = buildStatements(env.NAV_DB, plan, new Set(confirmed),
      env.ICON_API || 'https://faviconsnap.com/api/favicon?url=');
    const hasWrites = statements.length > 0;
    const initialRoots = isTwoWay && !client.source_id && hasMore && snapshot.folderIds && !snapshot.projectRoots
      ? preserveInitialSyncRoots(env.NAV_DB, client.id, snapshot, project.rootIds) : [];
    statements.unshift(...guards, ...initialRoots);
    const planEnd = statements.length;
    const isPending = isTwoWay && (snapshot.folderIds || snapshot.projectRoots) && hasMore
      && (!client.source_id || client.folder_id.startsWith('pending:'));
    const folderScopeId = `${isPending ? 'pending:' : ''}${syncFolderScopeId(snapshot)}`;
    if (isTwoWay && hasWrites) statements.push(buildSyncScopeLimitGuard(env.NAV_DB, client.id, lease, snapshot, isPending));
    statements.push(env.NAV_DB.prepare('DELETE FROM bookmark_sync_delete_guards WHERE id = ?').bind(lease));
    statements.push(env.NAV_DB.prepare(`UPDATE bookmark_sync_clients SET source_id = ?, folder_id = ?,
      revision = revision + 1, last_sync = CURRENT_TIMESTAMP, lock_token = NULL, lock_until = 0
      WHERE id = ? AND lock_token = ?`)
      .bind(snapshot.sourceId, folderScopeId, client.id, lease));
    const results = await env.NAV_DB.batch([...statements, ...readStatements]);
    if (results.slice(guards.length, planEnd).some(result => result.meta?.changes !== 0)) {
      await markHomeCacheDirty(env, 'all');
    }
    const nextProject = isTwoWay ? await buildSyncProjectState({ ...client, source_id: snapshot.sourceId, folder_id: folderScopeId },
      snapshot, syncPlanDataFromResults(results.slice(-readStatements.length))) : null;
    return jsonResponse({ code: 200, data: { ...publicSyncPlan(plan, client.revision + 1, digest), hasMore,
      ...(isTwoWay ? { projectDigest: nextProject.digest, ...(!hasMore ? { committedProject: nextProject } : {}) } : {}),
    } });
  } catch (error) {
    const message = String(error?.message || '');
    if (message.includes(SYNC_SCOPE_LIMIT_ERROR)) {
      return errorResponse(`合并后的同步范围不能超过 ${INPUT_LIMITS.importCategories} 个分类或 ${INPUT_LIMITS.importSites} 条书签，请减少同步范围后重试`, 413);
    }
    if (isSiteUrlConflict(error) || DELETE_GUARD_ERROR_PATTERN.test(message)) {
      return errorResponse('项目书签、分类或同步关联已变化，请重新预览', 409);
    }
    if (!error.status) console.error('Bookmark sync failed:', error);
    return errorResponse(error.status ? error.message : '同步失败，请稍后重试', error.status || 500);
  } finally {
    if (lease && client) {
      await env.NAV_DB.prepare('UPDATE bookmark_sync_clients SET lock_token = NULL, lock_until = 0 WHERE id = ? AND lock_token = ?')
        .bind(client.id, lease).run().catch(error => console.error('Failed to release bookmark sync lock:', error));
    }
  }
}
```[cite: 14]

---

### 还有哪些接口也直接读了 `context.env`？

从目录清单看，`functions/api/` 下面还有分类、待审核、导入导出、备份、壁纸、AI 聊天等接口[cite: 1]。如果你希望把所有接口彻底改完，可以把下面几个文件再发给我：
* `functions/api/categories/index.js`
* `functions/api/config/import.js`
* `functions/api/wallpaper.js`[cite: 1]

或者你也可以先按这批文件替换测试。你现在打算继续发这几个接口文件，还是去配置 Turso / EdgeOne 部署？
