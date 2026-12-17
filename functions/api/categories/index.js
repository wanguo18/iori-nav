// functions/api/categories/index.js
import { isAdminAuthenticated, errorResponse, jsonResponse, markHomeCacheDirty } from '../../_middleware';
import { normalizeSortOrder, parsePagination } from '../../lib/utils';
import { normalizeCategoryName } from '../../lib/validators';
import { resolveRuntimeEnv } from '../../lib/storage-adapter';

export async function onRequestGet(context) {
  const { request } = context;
  const env = resolveRuntimeEnv(context.env);
  const url = new URL(request.url);

  const isAuthenticated = await isAdminAuthenticated(request, env);
  const includePrivate = isAuthenticated ? 1 : 0;
  const { page, pageSize, offset } = parsePagination(url.searchParams, {
    maxPageSize: isAuthenticated ? 10000 : 200,
  });

  try {
    const queryBase = `FROM category WHERE (is_private = 0 OR ? = 1)`;
    const query = `SELECT id, catelog, sort_order, parent_id, is_private, create_time, update_time ${queryBase} ORDER BY sort_order ASC, id ASC LIMIT ? OFFSET ?`;
    const countQuery = `SELECT COUNT(*) as total ${queryBase}`;

    const [{ results }, countResult] = await Promise.all([
      env.NAV_DB.prepare(query).bind(includePrivate, pageSize, offset).all(),
      env.NAV_DB.prepare(countQuery).bind(includePrivate).first(),
    ]);

    return jsonResponse({
      code: 200,
      data: results || [],
      total: countResult ? countResult.total : 0,
      page,
      pageSize,
    });
  } catch (e) {
    return errorResponse(`Failed to fetch categories: ${e.message}`, 500);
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
    const nameResult = normalizeCategoryName(body?.catelog ?? body?.name);
    if (!nameResult.ok) {
      return errorResponse(nameResult.message, 400);
    }

    const sortOrder = normalizeSortOrder(body?.sort_order);
    const parentId = Number(body?.parent_id) > 0 ? Number(body.parent_id) : 0;
    const isPrivate = body?.is_private ? 1 : 0;

    if (parentId > 0) {
      const parent = await env.NAV_DB
        .prepare('SELECT id, is_private FROM category WHERE id = ?')
        .bind(parentId)
        .first();
      if (!parent) {
        return errorResponse('Parent category not found', 400);
      }
      if (Number(parent.is_private) === 1 && isPrivate === 0) {
        return errorResponse('子分类不能为公开状态，因为父分类为私密状态', 400);
      }
    }

    const insert = await env.NAV_DB
      .prepare('INSERT INTO category (catelog, sort_order, parent_id, is_private) VALUES (?, ?, ?, ?)')
      .bind(nameResult.value, sortOrder, parentId, isPrivate)
      .run();

    await markHomeCacheDirty(env, 'all');

    return jsonResponse({
      code: 201,
      message: 'Category created successfully',
      id: insert.meta?.last_row_id ?? null,
    }, 201);
  } catch (e) {
    return errorResponse(`Failed to create category: ${e.message}`, 500);
  }
}
