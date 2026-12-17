// functions/lib/storage-adapter.js

function normalizeTursoHttpUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Missing TURSO_DATABASE_URL');
  if (trimmed.startsWith('libsql://')) {
    return 'https://' + trimmed.slice('libsql://'.length);
  }
  return trimmed;
}

function toTursoArg(value) {
  if (value === null || value === undefined) {
    return { type: 'null', value: null };
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return { type: 'integer', value: String(value) };
  }
  if (typeof value === 'number') {
    return { type: 'float', value };
  }
  if (typeof value === 'boolean') {
    return { type: 'integer', value: value ? '1' : '0' };
  }
  return { type: 'text', value: String(value) };
}

function fromTursoValue(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer') return Number(cell.value);
  if (cell.type === 'float') return Number(cell.value);
  return cell.value ?? null;
}

function rowsToObjects(cols, rows) {
  const names = (cols || []).map(c => c.name);
  return (rows || []).map(row => {
    const obj = {};
    row.forEach((cell, idx) => {
      obj[names[idx]] = fromTursoValue(cell);
    });
    return obj;
  });
}

async function executeTursoStatements(env, statements) {
  const baseUrl = normalizeTursoHttpUrl(env.TURSO_DATABASE_URL);
  const authToken = String(env.TURSO_AUTH_TOKEN || '').trim();
  const endpoint = `${baseUrl}/v2/pipeline`;

  const requests = statements.map(({ sql, args = [] }) => ({
    type: 'execute',
    stmt: {
      sql,
      args: args.map(toTursoArg),
    },
  }));
  requests.push({ type: 'close' });

  const headers = { 'Content-Type': 'application/json' };
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requests }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Turso HTTP ${res.status}: ${errText}`);
  }

  const data = await res.json();
  return data.results || [];
}

function createDbAdapter(env) {
  const runSql = async (sql, args = []) => {
    const results = await executeTursoStatements(env, [{ sql, args }]);
    const first = results[0];
    if (!first || first.type === 'error') {
      throw new Error(first?.error?.message || 'Turso SQL execution failed');
    }
    const execResult = first.response?.result || {};
    const objects = rowsToObjects(execResult.cols, execResult.rows);
    return {
      results: objects,
      success: true,
      meta: {
        changes: execResult.affected_row_count ?? 0,
        last_row_id: execResult.last_insert_rowid ?? null,
      },
    };
  };

  const prepare = (sql) => {
    const bind = (...args) => ({
      sql,
      args,
      all: () => runSql(sql, args),
      first: async () => {
        const res = await runSql(sql, args);
        return res.results[0] ?? null;
      },
      run: () => runSql(sql, args),
    });

    return {
      sql,
      args: [],
      bind,
      all: () => runSql(sql, []),
      first: async () => {
        const res = await runSql(sql, []);
        return res.results[0] ?? null;
      },
      run: () => runSql(sql, []),
    };
  };

  const batch = async (statements = []) => {
    if (!statements.length) return [];
    const pipelineResults = await executeTursoStatements(env, statements);
    const outputs = [];
    for (let i = 0; i < statements.length; i++) {
      const item = pipelineResults[i];
      if (!item || item.type === 'error') {
        throw new Error(item?.error?.message || `Turso batch statement ${i} failed`);
      }
      const execResult = item.response?.result || {};
      outputs.push({
        results: rowsToObjects(execResult.cols, execResult.rows),
        success: true,
        meta: {
          changes: execResult.affected_row_count ?? 0,
          last_row_id: execResult.last_insert_rowid ?? null,
        },
      });
    }
    return outputs;
  };

  return {
    prepare,
    batch,
    exec: async (sql) => {
      await runSql(sql, []);
      return { count: 1, duration: 0 };
    },
  };
}

function createKvAdapter(db) {
  let tableReady = false;

  const ensureKvTable = async () => {
    if (tableReady) return;
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS kv_store (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        expires_at INTEGER
      )
    `).run();
    tableReady = true;
  };

  return {
    get: async (key) => {
      await ensureKvTable();
      const nowSec = Math.floor(Date.now() / 1000);
      const row = await db
        .prepare('SELECT v, expires_at FROM kv_store WHERE k = ?')
        .bind(String(key))
        .first();
      if (!row) return null;
      if (row.expires_at && Number(row.expires_at) <= nowSec) {
        await db.prepare('DELETE FROM kv_store WHERE k = ?').bind(String(key)).run();
        return null;
      }
      return row.v ?? null;
    },
    put: async (key, value, options = {}) => {
      await ensureKvTable();
      const ttl = Number(options?.expirationTtl);
      const expiresAt = Number.isFinite(ttl) && ttl > 0
        ? Math.floor(Date.now() / 1000) + Math.floor(ttl)
        : null;
      await db
        .prepare('INSERT OR REPLACE INTO kv_store (k, v, expires_at) VALUES (?, ?, ?)')
        .bind(String(key), String(value), expiresAt)
        .run();
    },
    delete: async (key) => {
      await ensureKvTable();
      await db.prepare('DELETE FROM kv_store WHERE k = ?').bind(String(key)).run();
    },
  };
}

export function resolveRuntimeEnv(env = {}) {
  const hasNativeDb = Boolean(env?.NAV_DB && typeof env.NAV_DB.prepare === 'function');
  const hasNativeKv = Boolean(env?.NAV_AUTH && typeof env.NAV_AUTH.get === 'function');

  if (hasNativeDb && hasNativeKv) {
    return env;
  }

  const db = hasNativeDb ? env.NAV_DB : createDbAdapter(env);
  const kv = hasNativeKv ? env.NAV_AUTH : createKvAdapter(db);

  return {
    ...env,
    NAV_DB: db,
    NAV_AUTH: kv,
  };
}
