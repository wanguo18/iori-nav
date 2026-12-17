// functions/_middleware.js

import { ensureSchemaReady } from './lib/schema-migration';
import { HOME_CACHE_VERSION, HOME_CACHE_TTL } from './constants';
import { normalizeSortOrder } from './lib/utils';
import { getBookmarkSyncClient } from './lib/bookmark-sync-auth';
import { resolveRuntimeEnv } from './lib/storage-adapter';

export { normalizeSortOrder };

export const GRAPH_CACHE_GENERATION_KEY = 'graph_cache_generation';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "frame-ancestors 'self'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
const HSTS_HEADER = 'max-age=31536000';

function withSecurityHeaders(response, requestUrl) {
  const isHttps = new URL(requestUrl).protocol === 'https:';

  const alreadyComplete = Object.keys(SECURITY_HEADERS)
    .every(name => response.headers.has(name))
    && (!isHttps || response.headers.has('Strict-Transport-Security'));

  if (alreadyComplete) return response;

  const secured = new Response(response.body, response);

  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!secured.headers.has(name)) {
      secured.headers.set(name, value);
    }
  }

  if (isHttps && !secured.headers.has('Strict-Transport-Security')) {
    secured.headers.set('Strict-Transport-Security', HSTS_HEADER);
  }

  return secured;
}

export function isSubmissionEnabled(env) {
  return String(env.ENABLE_PUBLIC_SUBMISSION) === 'true';
}

export async function isAdminAuthenticated(request, env) {
  const cookie = request.headers.get('Cookie');
  if (!cookie) return false;

  const match = cookie.match(/admin_session=([^;]+)/);
  if (!match) return false;

  const token = match[1];
  const session = await env.NAV_AUTH.get(`session_${token}`);

  return Boolean(session);
}

export function errorResponse(message, status) {
  return new Response(JSON.stringify({ code: status, message }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

export function getHomeCacheKey(scope, generation = null) {
  const key = `home_html_${scope}_${HOME_CACHE_VERSION}`;
  return generation === null ? key : `${key}_${generation}`;
}

export function getHomeDirtyKey(scope) {
  return `home_dirty_${scope}_${HOME_CACHE_VERSION}`;
}

export async function getHomeCacheDirtyValue(env, scope) {
  try {
    return await env.NAV_AUTH.get(getHomeDirtyKey(scope));
  } catch (e) {
    console.error('Failed to read home cache dirty value:', e);
    throw e;
  }
}

export async function clearHomeCache(env, scope = 'all') {
  try {
    const keys = [];
    const generation = env.NAV_DB ? await getGraphCacheGeneration(env) : null;
    if (env.NAV_DB && generation === null) {
      throw new Error('Failed to read cache generation');
    }

    if (scope === 'all' || scope === 'public') {
      keys.push(getHomeCacheKey('public'));
      if (generation !== null) keys.push(getHomeCacheKey('public', generation));
    }

    if (scope === 'all' || scope === 'private') {
      keys.push(getHomeCacheKey('private'));
      if (generation !== null) keys.push(getHomeCacheKey('private', generation));
    }

    await Promise.all(keys.map(key => env.NAV_AUTH.delete(key)));
  } catch (e) {
    console.error('Failed to clear home cache:', e);
    throw e;
  }
}

export async function clearGraphCache(env, { throwOnError = false } = {}) {
  const generation = crypto.randomUUID();

  if (env?.NAV_DB && typeof env.NAV_DB.prepare === 'function') {
    try {
      await env.NAV_DB
        .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
        .bind(GRAPH_CACHE_GENERATION_KEY, generation)
        .run();
    } catch (e) {
      console.warn('Failed to clear graph cache:', e);
      if (throwOnError) throw e;
    }
    return;
  }

  if (!env?.NAV_AUTH || typeof env.NAV_AUTH.put !== 'function') return;
  try {
    await env.NAV_AUTH.put(GRAPH_CACHE_GENERATION_KEY, generation);
  } catch (e) {
    console.warn('Failed to clear graph cache:', e);
    if (throwOnError) throw e;
  }
}

export async function getGraphCacheGeneration(env) {
  if (env?.NAV_DB && typeof env.NAV_DB.prepare === 'function') {
    try {
      const result = await env.NAV_DB
        .prepare('SELECT value FROM settings WHERE key = ?')
        .bind(GRAPH_CACHE_GENERATION_KEY)
        .first();
      return result?.value || '0';
    } catch (e) {
      console.warn('Failed to read graph cache generation:', e);
      return null;
    }
  }

  if (!env?.NAV_AUTH || typeof env.NAV_AUTH.get !== 'function') return null;
  try {
    return (await env.NAV_AUTH.get(GRAPH_CACHE_GENERATION_KEY)) || '0';
  } catch (e) {
    console.warn('Failed to read graph cache generation:', e);
    return null;
  }
}

export async function markHomeCacheDirty(env, scope = 'all') {
  await clearGraphCache(env);

  try {
    const keys = [];
    const dirtyValue = crypto.randomUUID();

    if (scope === 'all' || scope === 'public') {
      keys.push(getHomeDirtyKey('public'));
    }

    if (scope === 'all' || scope === 'private') {
      keys.push(getHomeDirtyKey('private'));
    }

    await Promise.all(
      keys.map(key => env.NAV_AUTH.put(key, dirtyValue, { expirationTtl: HOME_CACHE_TTL }))
    );
  } catch (e) {
    console.error('Failed to mark home cache dirty:', e);

    try {
      await clearHomeCache(env, scope);
    } catch (cacheError) {
      console.error('Failed to clear home cache as fallback:', cacheError);
    }
  }
}

function getHomeDirtyKeys(scope) {
  const keys = [];

  if (scope === 'all' || scope === 'public') {
    keys.push(getHomeDirtyKey('public'));
  }

  if (scope === 'all' || scope === 'private') {
    keys.push(getHomeDirtyKey('private'));
  }

  return keys;
}

async function deleteHomeDirtyKeys(env, keys, shouldDelete) {
  try {
    await Promise.all(keys.map(async (key) => {
      if (await shouldDelete(key)) {
        await env.NAV_AUTH.delete(key);
      }
    }));
  } catch (e) {
    console.error('Failed to clear home cache dirty flag:', e);
  }
}

export async function clearHomeCacheDirty(env, scope = 'all') {
  await deleteHomeDirtyKeys(env, getHomeDirtyKeys(scope), async () => true);
}

export async function clearHomeCacheDirtyIfValue(env, scope, expectedValue) {
  await deleteHomeDirtyKeys(env, getHomeDirtyKeys(scope), async (key) => {
    const latestValue = await env.NAV_AUTH.get(key);
    return latestValue === expectedValue;
  });
}

export async function writeHomeCacheIfUnchanged(env, scope, html, expectedGeneration) {
  if (expectedGeneration === null || expectedGeneration === undefined || !env.NAV_DB) return false;

  const latestGeneration = await getGraphCacheGeneration(env);
  if (latestGeneration !== expectedGeneration) return false;

  await env.NAV_AUTH.put(getHomeCacheKey(scope, expectedGeneration), html, { expirationTtl: HOME_CACHE_TTL });
  return true;
}

export function buildSessionCookie(token, options = {}) {
  const maxAge = options.maxAge !== undefined ? options.maxAge : 86400;
  return `admin_session=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function getSessionToken(request) {
  const cookie = request.headers.get('Cookie');
  if (!cookie) return null;
  const match = cookie.match(/admin_session=([^;]+)/);
  return match ? match[1] : null;
}

export const MAX_TIMING_SAFE_INPUT_LENGTH = 4096;

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length > MAX_TIMING_SAFE_INPUT_LENGTH || b.length > MAX_TIMING_SAFE_INPUT_LENGTH) {
    return false;
  }
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) {
    const dummy = new Uint8Array(bufA.byteLength);
    crypto.subtle.timingSafeEqual(bufA, dummy);
    return false;
  }
  return crypto.subtle.timingSafeEqual(bufA, bufB);
}

export async function validateCsrfToken(request, env) {
  const sessionToken = getSessionToken(request);
  if (!sessionToken) return { valid: false };

  const storedToken = await env.NAV_AUTH.get(`csrf_${sessionToken}`);
  if (!storedToken) return { valid: false };

  const headerToken = request.headers.get('X-CSRF-Token');
  if (!headerToken) return { valid: false };

  return { valid: timingSafeEqual(headerToken, storedToken) };
}

function isSameOrigin(value, url) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === url.protocol && parsed.host === url.host;
  } catch {
    return false;
  }
}

export function validateOrigin(request) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin) return isSameOrigin(origin, url);

  const referer = request.headers.get('Referer');
  if (referer) return isSameOrigin(referer, url);

  return false;
}

export async function onRequest(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);
  context.env = env;

  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const respond = (response) => withSecurityHeaders(response, request.url);

  try {
    if (env.NAV_DB) {
      const isHomePageGet = method === 'GET' && url.pathname === '/' && !url.search;
      if (!isHomePageGet) {
        await ensureSchemaReady(env);
      }
    }

    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) && url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/sync/bookmarks' && method === 'POST') {
        const client = await getBookmarkSyncClient(request, env);
        if (!client) return respond(errorResponse('授权码无效或连接已撤销', 401));
        if (!context.data) context.data = {};
        context.data.bookmarkSyncClient = client;
      } else if (url.pathname === '/api/config/submit') {
        if (!validateOrigin(request)) {
          return respond(errorResponse('Forbidden: invalid origin', 403));
        }
      } else {
        const { valid } = await validateCsrfToken(request, env);
        if (!valid) {
          return respond(errorResponse('Forbidden: invalid CSRF token', 403));
        }
      }
    }

    return respond(await context.next());
  } catch (e) {
    const errorId = crypto.randomUUID();
    console.error(`Unhandled middleware error [${errorId}]:`, e);
    if (url.pathname.startsWith('/api/')) {
      const response = respond(errorResponse('Internal Server Error', 500));
      response.headers.set('X-Error-Id', errorId);
      return response;
    }
    return respond(new Response('Internal Server Error', {
      status: 500,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Error-Id': errorId,
      },
    }));
  }
}
```[cite: 5]

这里把 `context.env = env` 也挂回去了，后续的接口和工具函数即使直接读 `context.env`，也能拿到适配后的 `NAV_DB` 和 `NAV_AUTH`[cite: 5]。接下来你发 `functions/lib/schema-migration.js`、`functions/lib/bookmark-sync-auth.js`、`functions/admin/login.js` 过来，我继续帮你改[cite: 1]。
