import { createPool } from '@vercel/postgres';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const pool = createPool();

const ALLOWED_TABLES = new Set([
  'product_items', 'product_categories', 'product_variants', 'product_skus',
  'blog_posts', 'blog_categories',
]);

// Write access is limited to order creation
const WRITE_TABLES = new Set(['order_headers', 'order_items']);

// Join definitions per table
const JOINS: Record<string, Record<string, {
  relTable: string;
  on: string;
  kind: 'object' | 'array';
}>> = {
  product_items: {
    product_categories: { relTable: 'product_categories', on: 'product_categories.id = product_items.category_id', kind: 'object' },
  },
  blog_posts: {
    blog_categories: { relTable: 'blog_categories', on: 'blog_categories.id = blog_posts.category_id', kind: 'object' },
  },
  order_headers: {
    order_items: { relTable: 'order_items', on: 'order_items.order_id = order_headers.id', kind: 'array' },
  },
};

function safeIdent(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(name)) throw new Error(`Invalid identifier: ${name}`);
  return name;
}

interface ParsedSelect {
  mainCols: string;
  extraCols: string[];
  joins: string[];
  needsGroupBy: boolean;
}

function parseSelect(table: string, raw: string): ParsedSelect {
  const joins: string[] = [];
  const extraCols: string[] = [];
  let needsGroupBy = false;

  const embedRe = /(\w+)\(([^)]*)\)/g;
  let mainPart = raw;
  const embedMatches: Array<{ full: string; rel: string; cols: string }> = [];

  let m: RegExpExecArray | null;
  while ((m = embedRe.exec(raw)) !== null) {
    embedMatches.push({ full: m[0], rel: m[1], cols: m[2] });
    mainPart = mainPart.replace(m[0], '').replace(/,\s*,/, ',').replace(/,\s*$/, '').replace(/^\s*,/, '');
  }

  // Build main column list
  const mainCols = mainPart.trim() === '' || mainPart.trim() === '*'
    ? `${table}.*`
    : mainPart.split(',').map(c => {
        const t = c.trim();
        return t === '*' ? `${table}.*` : `${table}.${safeIdent(t)}`;
      }).join(', ');

  const tableJoins = JOINS[table] ?? {};
  for (const { rel, cols } of embedMatches) {
    const def = tableJoins[rel];
    if (!def) continue;

    safeIdent(rel);
    joins.push(`LEFT JOIN ${def.relTable} ON ${def.on}`);

    if (def.kind === 'array') {
      extraCols.push(`COALESCE(json_agg(${def.relTable}.*) FILTER (WHERE ${def.relTable}.id IS NOT NULL), '[]'::json) AS ${rel}`);
      needsGroupBy = true;
    } else {
      const colList = cols.trim() === '*' || cols.trim() === ''
        ? null
        : cols.split(',').map(c => c.trim()).filter(Boolean);

      const jsonExpr = colList
        ? `json_build_object(${colList.map(c => `'${safeIdent(c)}', ${def.relTable}.${safeIdent(c)}`).join(', ')})`
        : `row_to_json(${def.relTable}.*)`;

      extraCols.push(`CASE WHEN ${def.relTable}.id IS NOT NULL THEN ${jsonExpr} ELSE NULL END AS ${rel}`);
    }
  }

  return { mainCols, extraCols, joins, needsGroupBy };
}

function buildWhere(table: string, filters: Record<string, unknown>): { clause: string; params: unknown[] } {
  const conds: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  for (const [key, val] of Object.entries(filters)) {
    if (key.startsWith('__is__')) {
      const col = safeIdent(key.slice(6));
      conds.push(val === null ? `${table}.${col} IS NULL` : `${table}.${col} IS NOT NULL`);
    } else if (key.startsWith('__neq__')) {
      const col = safeIdent(key.slice(7));
      params.push(val); conds.push(`${table}.${col} != $${idx++}`);
    } else if (key.startsWith('__ilike__')) {
      const col = safeIdent(key.slice(9));
      params.push(val); conds.push(`${table}.${col} ILIKE $${idx++}`);
    } else {
      const col = safeIdent(key);
      params.push(val); conds.push(`${table}.${col} = $${idx++}`);
    }
  }

  return { clause: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed', data: null });

  const {
    action = 'select',
    table,
    select: selectStr = '*',
    filters = {},
    order,
    limit,
    range,
    single,
    maybeSingle,
    data: insertData,
    count: withCount,
  } = (req.body ?? {}) as Record<string, unknown>;

  if (!table || typeof table !== 'string') return res.status(400).json({ error: 'Missing table', data: null });

  const isWrite = action === 'insert';
  const allowedSet = isWrite ? WRITE_TABLES : ALLOWED_TABLES;
  if (!allowedSet.has(table) && !WRITE_TABLES.has(table)) {
    return res.status(403).json({ error: 'Access denied', data: null });
  }
  if (isWrite && !WRITE_TABLES.has(table)) {
    return res.status(403).json({ error: 'Write access denied', data: null });
  }

  try {
    if (action === 'select') {
      const { mainCols, extraCols, joins, needsGroupBy } = parseSelect(table, String(selectStr));
      const allSelect = [mainCols, ...extraCols].join(', ');
      const { clause: whereClause, params } = buildWhere(table, filters as Record<string, unknown>);

      let orderClause = '';
      if (order && typeof order === 'object') {
        const o = order as { column: string; ascending: boolean };
        orderClause = `ORDER BY ${table}.${safeIdent(o.column)} ${o.ascending ? 'ASC' : 'DESC'}`;
      }

      const groupBy = needsGroupBy ? `GROUP BY ${table}.id` : '';

      let limitClause = '';
      if (Array.isArray(range)) {
        const [from, to] = range as [number, number];
        limitClause = `LIMIT ${to - from + 1} OFFSET ${from}`;
      } else if (limit) {
        limitClause = `LIMIT ${Number(limit)}`;
      }

      let count: number | null = null;
      if (withCount) {
        const cr = await pool.query(
          `SELECT COUNT(*) FROM ${table} ${joins.join(' ')} ${whereClause}`,
          params
        );
        count = parseInt(cr.rows[0].count);
      }

      const query = `
        SELECT ${allSelect}
        FROM ${table}
        ${joins.join(' ')}
        ${whereClause}
        ${groupBy}
        ${orderClause}
        ${limitClause}
      `;

      const { rows } = await pool.query(query, params);

      if (single || maybeSingle) {
        return res.status(200).json({ data: rows[0] ?? null, error: null, count });
      }
      return res.status(200).json({ data: rows, error: null, count });

    } else if (action === 'insert') {
      const dataArr = Array.isArray(insertData) ? insertData : [insertData];
      const cols = Object.keys(dataArr[0] as object);
      const colList = cols.map(safeIdent).join(', ');

      const placeholders: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      for (const row of dataArr) {
        const r = row as Record<string, unknown>;
        placeholders.push(`(${cols.map(() => `$${idx++}`).join(', ')})`);
        params.push(...cols.map(c => r[c]));
      }

      const { rows } = await pool.query(
        `INSERT INTO ${table} (${colList}) VALUES ${placeholders.join(', ')} RETURNING *`,
        params
      );

      return res.status(200).json({ data: single ? (rows[0] ?? null) : rows, error: null });
    }

    return res.status(400).json({ error: 'Unknown action', data: null });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[api/db]', msg);
    return res.status(500).json({ error: msg, data: null });
  }
}
