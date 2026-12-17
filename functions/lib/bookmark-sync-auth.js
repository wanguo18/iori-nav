// functions/lib/bookmark-sync-auth.js
import { resolveRuntimeEnv } from './storage-adapter';

export async function digestSyncValue(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function getBookmarkSyncClient(request, env) {
  const runtimeEnv = resolveRuntimeEnv(env);
  const authorization = request.headers.get('Authorization') || '';
  const match = authorization.match(/^Bearer (iori_[a-f0-9]{64})$/);
  if (!match) return null;
  const hash = await digestSyncValue(match[1]);
  return runtimeEnv.NAV_DB.prepare('SELECT * FROM bookmark_sync_clients WHERE token_hash = ?')
    .bind(hash).first();
}
```[cite: 9]

---

### 3. 替换 `functions/lib/schema-migration.js`

在 `ensureSchemaReady(env)` 开头加上 `const runtimeEnv = resolveRuntimeEnv(env);` 并统一使用 `runtimeEnv`[cite: 10]：

```javascript
// functions/lib/schema-migration.js
import { DB_SCHEMA, SCHEMA_VERSION, PREVIOUS_SCHEMA_VERSION } from '../constants';
import { normalizeUrlKey } from './utils';
import { resolveRuntimeEnv } from './storage-adapter';

const BASE_SCHEMA_STATEMENTS = DB_SCHEMA.split(';').map(sql => sql.trim()).filter(Boolean);
let schemaReady = false;
let schemaReadyPromise = null;

export const PRIVACY_GUARD_TRIGGER_STATEMENTS = [
  `CREATE TRIGGER IF NOT EXISTS trg_privacy_category_insert
  BEFORE INSERT ON category
  WHEN COALESCE(NEW.is_private, 0) = 0
    AND NEW.parent_id IS NOT NULL
    AND NEW.parent_id != 0
    AND EXISTS (
      SELECT 1 FROM category
      WHERE id = NEW.parent_id AND COALESCE(is_private, 0) = 1
    )
  BEGIN
    SELECT RAISE(ABORT, 'privacy_guard_private_parent');
  END`,
  `CREATE TRIGGER IF NOT EXISTS trg_privacy_category_update
  BEFORE UPDATE OF is_private, parent_id ON category
  WHEN COALESCE(NEW.is_private, 0) = 0
    AND NEW.parent_id IS NOT NULL
    AND NEW.parent_id != 0
    AND EXISTS (
      SELECT 1 FROM category
      WHERE id = NEW.parent_id AND COALESCE(is_private, 0) = 1
    )
  BEGIN
    SELECT RAISE(ABORT, 'privacy_guard_private_parent');
  END`,
  `CREATE TRIGGER IF NOT EXISTS trg_privacy_site_insert
  BEFORE INSERT ON sites
  WHEN COALESCE(NEW.is_private, 0) = 0
    AND EXISTS (
      SELECT 1 FROM category
      WHERE id = NEW.catelog_id AND COALESCE(is_private, 0) = 1
    )
  BEGIN
    SELECT RAISE(ABORT, 'privacy_guard_private_category');
  END`,
  `CREATE TRIGGER IF NOT EXISTS trg_privacy_site_update
  BEFORE UPDATE OF is_private, catelog_id ON sites
  WHEN COALESCE(NEW.is_private, 0) = 0
    AND EXISTS (
      SELECT 1 FROM category
      WHERE id = NEW.catelog_id AND COALESCE(is_private, 0) = 1
    )
  BEGIN
    SELECT RAISE(ABORT, 'privacy_guard_private_category');
  END`,
];

export const PRIVACY_GUARD_REPAIR_STATEMENTS = [
  `WITH RECURSIVE private_categories(id) AS (
    SELECT id FROM category WHERE COALESCE(is_private, 0) = 1
    UNION
    SELECT c.id
    FROM category c
    INNER JOIN private_categories p ON c.parent_id = p.id
  )
  UPDATE category
  SET is_private = 1
  WHERE id IN (SELECT id FROM private_categories)
    AND COALESCE(is_private, 0) = 0`,
  `UPDATE sites
  SET is_private = 1
  WHERE COALESCE(is_private, 0) = 0
    AND EXISTS (
      SELECT 1 FROM category
      WHERE category.id = sites.catelog_id
        AND COALESCE(category.is_private, 0) = 1
    )`,
];

export const CATEGORY_CYCLE_GUARD_ERROR = 'category_cycle_guard';

const cycleGuardBody = (event) => `CREATE TRIGGER trg_category_no_cycle_${event.toLowerCase()}
  BEFORE ${event === 'UPDATE' ? 'UPDATE OF parent_id' : event} ON category
  WHEN NEW.parent_id IS NOT NULL
    AND NEW.parent_id != 0
    ${event === 'INSERT' ? 'AND NEW.id > 0' : ''}
    AND EXISTS (
      WITH RECURSIVE ancestors(id) AS (
        SELECT NEW.parent_id
        UNION
        SELECT c.parent_id FROM category c
        INNER JOIN ancestors a ON c.id = a.id
        WHERE c.parent_id IS NOT NULL AND c.parent_id != 0
      )
      SELECT 1 FROM ancestors WHERE id = NEW.id
        OR NOT EXISTS (
          SELECT 1 FROM ancestors a
          LEFT JOIN category c ON c.id = a.id
          WHERE c.id IS NULL OR c.parent_id IS NULL OR c.parent_id = 0
        )
    )
  BEGIN
    SELECT RAISE(ABORT, '${CATEGORY_CYCLE_GUARD_ERROR}');
  END`;

export const CATEGORY_CYCLE_GUARD_TRIGGER_NAMES = [
  'trg_category_no_cycle_update',
  'trg_category_no_cycle_insert',
];

export const CATEGORY_CYCLE_GUARD_TRIGGER_STATEMENTS = [
  'DROP TRIGGER IF EXISTS trg_category_no_cycle_update',
  'DROP TRIGGER IF EXISTS trg_category_no_cycle_insert',
  cycleGuardBody('UPDATE'),
  cycleGuardBody('INSERT'),
];

const URL_KEY_CURSOR = `schema_site_url_key_cursor_${SCHEMA_VERSION}`;
const URL_KEY_PAGES_PER_REQUEST = 3;

const SITE_URL_KEY_TRIGGER = `CREATE TRIGGER trg_sites_clear_stale_url_key
  AFTER UPDATE OF url ON sites
  WHEN NEW.url <> OLD.url AND NEW.url_key IS NOT (
    SELECT rtrim(substr(NEW.url, 1, suffix - 1), '/') || substr(NEW.url, suffix)
    FROM (SELECT min(instr(NEW.url || '?', '?'), instr(NEW.url || '#', '#')) AS suffix)
  )
  BEGIN
    UPDATE sites SET url_key = NULL WHERE id = NEW.id;
  END`;

async function runBaseSchema(db) {
  const statements = BASE_SCHEMA_STATEMENTS
    .filter(sql => sql.startsWith('CREATE TABLE'))
    .map(sql => db.prepare(sql));

  if (statements.length > 0) {
    await db.batch(statements);
  }
}

async function backfillSiteUrlKeys(db, lastId) {
  const pageSize = 1000;
  const encoder = new TextEncoder();
  let skipped = 0;
  let isComplete = false;
  for (let page = 0; page < URL_KEY_PAGES_PER_REQUEST; page++) {
    const { results } = await db.prepare(`SELECT id, url FROM sites
      WHERE url_key IS NULL AND id > ? ORDER BY id LIMIT ?`).bind(lastId, pageSize).all();
    isComplete = results.length < pageSize;
    if (!results.length) break;

    const seen = new Set();
    const statements = [];
    let chunk = [];
    let bytes = 2;
    function flush() {
      if (!chunk.length) return;
      statements.push(db.prepare(`UPDATE sites NOT INDEXED SET url_key = json_extract(j.value, '$.key')
        FROM json_each(?) j
        WHERE sites.id = json_extract(j.value, '$.id') AND sites.url = json_extract(j.value, '$.url')
          AND sites.url_key IS NULL
          AND NOT EXISTS (SELECT 1 FROM sites owner WHERE owner.url_key = json_extract(j.value, '$.key'))`)
        .bind(JSON.stringify(chunk)));
      chunk = [];
      bytes = 2;
    }
    for (const { id, url } of results) {
      const key = normalizeUrlKey(url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const row = { id, url, key };
      const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
      if (bytes + size > 1500000) flush();
      chunk.push(row);
      bytes += size;
    }
    flush();
    const nextId = results.at(-1).id;
    statements.push(db.prepare('UPDATE settings SET value = ? WHERE key = ? AND value = ?')
      .bind(String(nextId), URL_KEY_CURSOR, String(lastId)));
    const writes = await db.batch(statements);
    const cursorUpdate = writes.pop();
    if (cursorUpdate.meta.changes === 0) return false;
    skipped += results.length - writes.reduce((sum, write) => sum + write.meta.changes, 0);
    if (isComplete) break;
    lastId = nextId;
  }
  if (skipped) console.warn(`书签 URL 迁移保留了 ${skipped} 条重复、无效或已变更的记录`);
  return isComplete;
}

async function runIncrementalMigrations(env) {
  const [sitesColumns, categoryColumns, pendingColumns] = await Promise.all([
    env.NAV_DB.prepare('PRAGMA table_info(sites)').all(),
    env.NAV_DB.prepare('PRAGMA table_info(category)').all(),
    env.NAV_DB.prepare('PRAGMA table_info(pending_sites)').all(),
  ]);
  const sitesCols = new Set((sitesColumns.results || []).map(column => column.name));
  const categoryCols = new Set((categoryColumns.results || []).map(column => column.name));
  const pendingCols = new Set((pendingColumns.results || []).map(column => column.name));

  const alterStatements = [];

  if (!sitesCols.has('url_key')) {
    alterStatements.push(env.NAV_DB.prepare('ALTER TABLE sites ADD COLUMN url_key TEXT'));
  }
  if (!sitesCols.has('is_private')) {
    alterStatements.push(env.NAV_DB.prepare('ALTER TABLE sites ADD COLUMN is_private INTEGER DEFAULT 0'));
  }
  if (!sitesCols.has('catelog_name')) {
    alterStatements.push(env.NAV_DB.prepare('ALTER TABLE sites ADD COLUMN catelog_name TEXT'));
  }
  if (!pendingCols.has('catelog_name')) {
    alterStatements.push(env.NAV_DB.prepare('ALTER TABLE pending_sites ADD COLUMN catelog_name TEXT'));
  }
  if (!categoryCols.has('is_private')) {
    alterStatements.push(env.NAV_DB.prepare('ALTER TABLE category ADD COLUMN is_private INTEGER DEFAULT 0'));
  }
  if (!categoryCols.has('parent_id')) {
    alterStatements.push(env.NAV_DB.prepare('ALTER TABLE category ADD COLUMN parent_id INTEGER DEFAULT 0'));
  }
  for (const [table, columns] of [['sites', sitesCols], ['category', categoryCols]]) {
    for (const column of ['sync_key', 'sync_data']) {
      if (!columns.has(column)) {
        alterStatements.push(env.NAV_DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`));
      }
    }
  }

  for (const statement of alterStatements) {
    try {
      await statement.run();
    } catch (error) {
      console.warn('Schema alter skipped:', error.message);
    }
  }

  await env.NAV_DB.batch([
    ...BASE_SCHEMA_STATEMENTS.filter(sql => sql.startsWith('CREATE INDEX')).map(sql => env.NAV_DB.prepare(sql)),
    env.NAV_DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_sync_key ON sites(sync_key)'),
    env.NAV_DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_category_sync_key ON category(sync_key)'),
    env.NAV_DB.prepare(`INSERT OR IGNORE INTO bookmark_sync_folders (sync_key, category_id, sync_data)
      SELECT sync_key, id, COALESCE(sync_data, '{}') FROM category WHERE sync_key IS NOT NULL AND sync_data IS NOT NULL`),
    env.NAV_DB.prepare('UPDATE category SET sync_data = NULL WHERE sync_data IS NOT NULL'),
    env.NAV_DB.prepare(`INSERT OR IGNORE INTO bookmark_sync_sites (sync_key, site_id, sync_data)
      SELECT sync_key, id, sync_data FROM sites WHERE sync_key IS NOT NULL AND sync_data IS NOT NULL`),
    env.NAV_DB.prepare(`UPDATE sites SET catelog_name = c.catelog FROM category c
      WHERE sites.catelog_name IS NULL AND sites.catelog_id = c.id`),
    env.NAV_DB.prepare(`UPDATE pending_sites SET catelog_name = c.catelog FROM category c
      WHERE pending_sites.catelog_name IS NULL AND pending_sites.catelog_id = c.id`),
    env.NAV_DB.prepare('DROP TRIGGER IF EXISTS trg_sites_clear_stale_url_key'),
    env.NAV_DB.prepare(SITE_URL_KEY_TRIGGER),
  ]);

  await env.NAV_DB.batch(
    [
      ...PRIVACY_GUARD_REPAIR_STATEMENTS,
      ...PRIVACY_GUARD_TRIGGER_STATEMENTS,
      ...CATEGORY_CYCLE_GUARD_TRIGGER_STATEMENTS,
    ]
      .map(sql => env.NAV_DB.prepare(sql))
  );

  if (!(await hasCurrentCycleGuards(env.NAV_DB))) {
    throw new Error('category cycle guard triggers missing or stale after migration');
  }

  await env.NAV_DB.batch([
    env.NAV_DB.prepare(`UPDATE sites SET url_key = NULL
      WHERE url_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)`).bind(URL_KEY_CURSOR),
    ...BASE_SCHEMA_STATEMENTS.filter(sql => sql.startsWith('CREATE UNIQUE INDEX')).map(sql => env.NAV_DB.prepare(sql)),
    env.NAV_DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, '0')").bind(URL_KEY_CURSOR),
  ]);
}

async function hasCurrentCycleGuards(db) {
  const cycleGuards = await db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_category_no_cycle_update', 'trg_category_no_cycle_insert')")
    .all();
  const guardRows = cycleGuards?.results || [];
  const guardNames = new Set(guardRows.map(row => row.name));
  return guardRows.length === CATEGORY_CYCLE_GUARD_TRIGGER_NAMES.length
    && CATEGORY_CYCLE_GUARD_TRIGGER_NAMES.every(name => guardNames.has(name))
    && guardRows.every(row => String(row.sql || '').includes(CATEGORY_CYCLE_GUARD_ERROR));
}

export async function ensureSchemaReady(env) {
  const runtimeEnv = resolveRuntimeEnv(env);
  if (!runtimeEnv || !runtimeEnv.NAV_DB) return;
  if (schemaReady) return;
  if (schemaReadyPromise) {
    await schemaReadyPromise;
    return;
  }

  schemaReadyPromise = (async () => {
    const kv = runtimeEnv.NAV_AUTH;

    if (kv) {
      try {
        const migrated = await kv.get(`schema_migrated_${SCHEMA_VERSION}`);
        if (migrated) {
          schemaReady = true;
          return;
        }
      } catch (error) {
        console.warn('Schema version check failed:', error);
      }
    }

    try {
      await runBaseSchema(runtimeEnv.NAV_DB);
      const cursor = await runtimeEnv.NAV_DB.prepare('SELECT value FROM settings WHERE key = ?').bind(URL_KEY_CURSOR).first();
      if (!cursor || !(await hasCurrentCycleGuards(runtimeEnv.NAV_DB))) await runIncrementalMigrations(runtimeEnv);
      const isComplete = await backfillSiteUrlKeys(runtimeEnv.NAV_DB, Number(cursor?.value ?? 0));
      if (!isComplete) return;

      if (kv) {
        await kv.put(`schema_migrated_${SCHEMA_VERSION}`, 'true');

        if (PREVIOUS_SCHEMA_VERSION && PREVIOUS_SCHEMA_VERSION !== SCHEMA_VERSION) {
          try {
            await kv.delete(`schema_migrated_${PREVIOUS_SCHEMA_VERSION}`);
          } catch (cleanupError) {
            console.warn('Previous schema marker cleanup failed:', cleanupError);
          }
        }
      }

      schemaReady = true;
    } catch (error) {
      console.error('Schema migration failed:', error);
    }
  })().finally(() => {
    schemaReadyPromise = null;
  });

  await schemaReadyPromise;
}
```[cite: 10]

---

### 4. 替换 `functions/admin/login.js`

在 `onRequestGet` 和 `onRequestPost` 开头加上 `const env = resolveRuntimeEnv(context.env);`[cite: 11]：

```javascript
// functions/admin/login.js

import { timingSafeEqual, buildSessionCookie, MAX_TIMING_SAFE_INPUT_LENGTH } from '../_middleware';
import { consumeRateLimit, clearRateLimitIfUnchanged, getClientIp, RATE_LIMIT_UNAVAILABLE_MESSAGE } from '../lib/rate-limit';
import { getTurnstileConfig, verifyTurnstileToken } from '../lib/turnstile';
import { escapeHTML } from '../lib/utils';
import { resolveRuntimeEnv } from '../lib/storage-adapter';

async function createAdminSession(env, ttl = 86400) {
  const token = crypto.randomUUID();
  await env.NAV_AUTH.put(`session_${token}`, Date.now().toString(), { expirationTtl: ttl });
  return token;
}

const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_SECONDS = 600;
const ALLOWED_LOGIN_DURATIONS = new Set([1, 7, 30, 60, 90]);

function renderLoginPage(message = '', env = {}, status = 200) {
  const hasError = Boolean(message);
  const safeMessage = hasError ? escapeHTML(message) : '';
  const siteName = escapeHTML(env.SITE_NAME || '灰色轨迹');
  const { siteKey, isConfigured, isComplete } = getTurnstileConfig(env);
  const shouldRenderTurnstile = isConfigured && siteKey;
  const turnstileScript = shouldRenderTurnstile
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : '';
  const turnstileWidget = shouldRenderTurnstile
    ? `<div class="form-group turnstile-group"><div class="cf-turnstile" data-sitekey="${escapeHTML(siteKey)}" data-theme="light" data-size="flexible"></div></div>`
    : '';
  const configWarning = isConfigured && !isComplete
    ? '<div class="error-message" role="alert">Turnstile 配置不完整，请同时设置 Site Key 和 Secret Key</div>'
    : '';

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>管理员登录 · ${siteName}</title>
  <meta name="theme-color" content="#f6f4fb">
  <link rel="icon" href="/favicon.svg?v=148aafdf" type="image/svg+xml">
  <link rel="stylesheet" href="/css/login.css?v=5a8cff09">
  <script src="/js/login.js?v=72d49e8f" defer></script>
  ${turnstileScript}
</head>
<body>
  <svg class="icon-definitions" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <symbol id="icon-bookmark" viewBox="0 0 24 24"><path d="M6 4h12v17l-6-4-6 4V4Z"/></symbol>
    <symbol id="icon-arrow" viewBox="0 0 24 24"><path d="M5 12h14m-6-6 6 6-6 6"/></symbol>
    <symbol id="icon-user" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/></symbol>
    <symbol id="icon-lock" viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/></symbol>
    <symbol id="icon-eye" viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></symbol>
    <symbol id="icon-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></symbol>
    <symbol id="icon-chevron" viewBox="0 0 24 24"><path d="m7 10 5 5 5-5"/></symbol>
    <symbol id="icon-spark" viewBox="0 0 24 24"><path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z"/></symbol>
  </svg>
  <div class="page-shell">
    <header class="page-header">
      <a href="/" class="brand" aria-label="${siteName}首页">
        <span class="brand-mark"><svg class="icon"><use href="#icon-bookmark"/></svg></span>
        <span>${siteName}<small>IORI NAV</small></span>
      </a>
      <a href="/" class="back-link"><span aria-hidden="true">←</span> 返回首页</a>
    </header>
    <main class="login-layout">
      <section class="intro" aria-labelledby="intro-title">
        <p class="eyebrow"><span></span> 你的世界，井然有序</p>
        <h2 id="intro-title">收藏每一份灵感，<br><span>留下自己的轨迹。</span></h2>
        <p class="intro-description">让散落的好网站有处可归。<br>从这里，继续整理你喜欢的世界。</p>
        <div class="bookmark-scene" aria-hidden="true">
          <div class="orbit orbit-one"></div><div class="orbit orbit-two"></div>
          <span class="scene-dot dot-one"></span><span class="scene-dot dot-two"></span>
          <div class="collection-window">
            <div class="window-bar"><span class="window-dots"><i></i><i></i><i></i></span><span>我的收藏夹</span><svg class="icon"><use href="#icon-bookmark"/></svg></div>
            <div class="window-content">
              <p class="collection-label">为热爱，留一个位置</p>
              <div class="collection-row"><span class="tile-icon tile-purple"><svg class="icon"><use href="#icon-spark"/></svg></span><span><b>灵感与创意</b><small>让好想法随时发生</small></span><span class="row-arrow">↗</span></div>
              <div class="collection-row"><span class="tile-icon tile-blue"><svg class="icon"><use href="#icon-bookmark"/></svg></span><span><b>阅读与探索</b><small>总有新的世界值得发现</small></span><span class="row-arrow">↗</span></div>
              <div class="collection-row"><span class="tile-icon tile-peach"><svg class="icon"><use href="#icon-clock"/></svg></span><span><b>日常与效率</b><small>把时间留给重要的事</small></span><span class="row-arrow">↗</span></div>
            </div>
          </div>
          <div class="floating-bookmark"><svg class="icon"><use href="#icon-bookmark"/></svg></div>
          <div class="saved-note"><span>✓</span> 美好，已收藏</div>
          <svg class="scene-spark icon"><use href="#icon-spark"/></svg>
        </div>
        <p class="intro-footnote"><span></span> 一个属于你的互联网角落</p>
      </section>
      <section class="login-container" aria-labelledby="login-title">
        <div class="form-heading">
          <span class="welcome-label">WELCOME BACK</span>
          <h1 class="login-title" id="login-title">管理员登录</h1>
          <p>欢迎回来，继续打理你的书签收藏。</p>
        </div>
        <form method="post" action="/admin/login" novalidate>
          <div class="form-group">
            <label for="username">用户名</label>
            <div class="input-wrap">
              <svg class="icon input-icon" aria-hidden="true"><use href="#icon-user"/></svg>
              <input type="text" id="username" name="username" required autocomplete="username" placeholder="请输入用户名" autofocus>
            </div>
          </div>
          <div class="form-group">
            <label for="password">密码</label>
            <div class="input-wrap">
              <svg class="icon input-icon" aria-hidden="true"><use href="#icon-lock"/></svg>
              <input type="password" id="password" name="password" required autocomplete="current-password" placeholder="请输入密码">
              <button type="button" class="password-toggle" id="passwordToggle" aria-label="显示密码" aria-pressed="false" aria-controls="password" hidden>
                <svg class="icon" aria-hidden="true"><use href="#icon-eye"/><path class="eye-slash" d="m3 3 18 18"/></svg>
              </button>
            </div>
          </div>
          <div class="form-group">
            <label for="duration" class="duration-label">登录有效期 <span>按你的使用习惯选择</span></label>
            <div class="input-wrap">
              <svg class="icon input-icon" aria-hidden="true"><use href="#icon-clock"/></svg>
              <select id="duration" name="duration" aria-describedby="duration-hint">
                <option value="1">1 天</option>
                <option value="7">7 天</option>
                <option value="30">30 天</option>
                <option value="60">60 天</option>
                <option value="90">90 天</option>
              </select>
              <svg class="icon select-chevron" aria-hidden="true"><use href="#icon-chevron"/></svg>
            </div>
            <p id="duration-hint" class="field-hint">公共设备建议选择 1 天，并在使用后退出。</p>
          </div>
          ${turnstileWidget}
          ${configWarning}
          ${hasError ? `<div class="error-message" role="alert">${safeMessage}</div>` : ''}
          <button type="submit" class="login-button"><span class="button-label">登 录</span><svg class="icon" aria-hidden="true"><use href="#icon-arrow"/></svg></button>
        </form>
        <div class="form-footer"><svg class="icon" aria-hidden="true"><use href="#icon-lock"/></svg><span>仅限管理员访问 · 妥善保管你的账号</span></div>
      </section>
    </main>
    <footer class="page-footer"><span>${siteName}</span><span>把喜欢的世界，留在这里。</span></footer>
  </div>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    }
  });
}

export async function onRequestGet(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);
  const url = new URL(request.url);
  const error = url.searchParams.get('error');

  return renderLoginPage(error || '', env);
}

export async function onRequestPost(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);

  try {
    const ip = getClientIp(request);

    const grant = await consumeRateLimit(env, `login_${ip}`, MAX_LOGIN_ATTEMPTS, LOCKOUT_SECONDS);
    if (grant.unavailable) {
      return renderLoginPage(RATE_LIMIT_UNAVAILABLE_MESSAGE, env, 503);
    }
    if (!grant.allowed) {
      return renderLoginPage('登录尝试过于频繁，请在最后一次获准尝试的 10 分钟后重试', env, 429);
    }

    const formData = await request.formData();
    const name = (formData.get('username') || '').trim();
    const rawPassword = formData.get('password');
    const password = typeof rawPassword === 'string' ? rawPassword : '';
    const durationDays = Number(formData.get('duration') || '1');
    if (!ALLOWED_LOGIN_DURATIONS.has(durationDays)) {
      return renderLoginPage('登录有效期无效', env);
    }
    const ttl = durationDays * 86400;
    const turnstileToken = String(formData.get('cf-turnstile-response') || '').trim();

    if (!name || !password) {
      return renderLoginPage('请输入用户名和密码', env);
    }

    const turnstileResult = await verifyTurnstileToken(turnstileToken, env, ip);
    if (!turnstileResult.ok) {
      return renderLoginPage(turnstileResult.message, env);
    }

    const storedUsername = await env.NAV_AUTH.get('admin_username');
    const storedPassword = await env.NAV_AUTH.get('admin_password');

    if (!storedUsername || !storedPassword) {
      console.error('Admin credentials not found in KV');
      return renderLoginPage('系统配置错误，请联系管理员', env);
    }

    if (storedUsername.length > MAX_TIMING_SAFE_INPUT_LENGTH || storedPassword.length > MAX_TIMING_SAFE_INPUT_LENGTH) {
      console.error(`Admin credentials exceed the supported length (${MAX_TIMING_SAFE_INPUT_LENGTH} characters)`);
      return renderLoginPage('系统配置错误，请联系管理员', env);
    }

    const usernameValid = timingSafeEqual(name, storedUsername);
    const passwordValid = timingSafeEqual(password, storedPassword);
    const isValid = usernameValid && passwordValid;

    if (isValid) {
      if (!(await clearRateLimitIfUnchanged(env, grant))) {
        return renderLoginPage(RATE_LIMIT_UNAVAILABLE_MESSAGE, env, 503);
      }
      const token = await createAdminSession(env, ttl);

      const csrfToken = crypto.randomUUID();
      await env.NAV_AUTH.put(`csrf_${token}`, csrfToken, { expirationTtl: ttl });

      return new Response(null, {
        status: 302,
        headers: {
          'Location': '/admin',
          'Set-Cookie': buildSessionCookie(token, { maxAge: ttl }),
        },
      });
    }

    return renderLoginPage('账号或密码错误，请重试', env);
  } catch (e) {
    console.error('Login error:', e);
    return renderLoginPage('登录处理出错，请稍后重试', env);
  }
}
```[cite: 11]

---

### 接下来怎么继续？

这 4 个文件改完后，后台登录、自动建表和书签同步鉴权就打通了。剩下的 `functions/api/` 里的业务接口如果直接读 `context.env`，也可以顺带包一层 `resolveRuntimeEnv`。

你现在是想**先继续发 `functions/api/` 里的接口文件**（比如 `functions/api/config/index.js`、`functions/api/sync/bookmarks.js`），还是**先去创建 Turso 数据库并拿到 `TURSO_DATABASE_URL` 和 `TURSO_AUTH_TOKEN`**？
