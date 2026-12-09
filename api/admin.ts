import { createPool } from '@vercel/postgres';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const pool = createPool();

const ADMIN_PIN = process.env.ADMIN_PIN || 'igrajse2025';

const ALLOWED_TABLES = new Set([
  'product_items', 'product_categories', 'product_variants', 'product_skus',
  'blog_posts', 'blog_categories', 'order_headers', 'order_items',
]);

function safeIdent(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(name)) throw new Error(`Invalid identifier: ${name}`);
  return name;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const auth = (req.headers.authorization ?? '').replace('Bearer ', '');
  if (auth !== ADMIN_PIN) return res.status(401).json({ error: 'Unauthorized' });

  const {
    action, table, data, id,
    filters, orderBy, selectQuery, searchColumn,
    page, pageSize,
  } = (req.body ?? {}) as Record<string, unknown>;

  if (!table || typeof table !== 'string' || !ALLOWED_TABLES.has(table)) {
    return res.status(403).json({ error: 'Invalid table' });
  }

  try {
    switch (action) {
      case 'list': {
        const size = Number(pageSize) || 5000;
        const offset = page ? (Number(page) - 1) * size : 0;

        const conds: string[] = [];
        const params: unknown[] = [];
        let idx = 1;

        if (filters && typeof filters === 'object') {
          for (const [key, val] of Object.entries(filters as Record<string, unknown>)) {
            if (val === undefined || val === null || val === '') continue;
            if (key === 'search' && typeof val === 'string') {
              const col = searchColumn ? safeIdent(String(searchColumn)) : 'name';
              params.push(`%${val}%`);
              conds.push(`${col} ILIKE $${idx++}`);
            } else {
              params.push(val);
              conds.push(`${safeIdent(key)} = $${idx++}`);
            }
          }
        }

        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const orderClause = orderBy && typeof orderBy === 'object'
          ? `ORDER BY ${safeIdent((orderBy as Record<string,unknown>).column as string)} ${(orderBy as Record<string,unknown>).ascending ? 'ASC' : 'DESC'}`
          : 'ORDER BY id DESC';

        const countRes = await pool.query(`SELECT COUNT(*) FROM ${table} ${where}`, params);
        const total = parseInt(countRes.rows[0].count);

        const dataParams = [...params, size, offset];
        const dataRes = await pool.query(
          `SELECT ${selectQuery ? String(selectQuery) : '*'} FROM ${table} ${where} ${orderClause} LIMIT $${idx++} OFFSET $${idx++}`,
          dataParams
        );

        return res.status(200).json({ rows: dataRes.rows, total });
      }

      case 'create': {
        const d = data as Record<string, unknown>;
        const cols = Object.keys(d).map(safeIdent);
        const vals = Object.values(d);
        const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
        const { rows } = await pool.query(
          `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
          vals
        );
        return res.status(200).json(rows[0]);
      }

      case 'update': {
        const d = data as Record<string, unknown>;
        const cols = Object.keys(d).map(safeIdent);
        const vals = Object.values(d);
        const setClause = cols.map((c, i) => `${c} = $${i + 1}`).join(', ');
        const { rows } = await pool.query(
          `UPDATE ${table} SET ${setClause} WHERE id = $${cols.length + 1} RETURNING *`,
          [...vals, id]
        );
        return res.status(200).json(rows[0]);
      }

      case 'delete': {
        await pool.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
        return res.status(200).json({ success: true });
      }

      case 'orders_with_items': {
        const { rows } = await pool.query(`
          SELECT oh.*,
            COALESCE(json_agg(oi.*) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS order_items
          FROM order_headers oh
          LEFT JOIN order_items oi ON oi.order_id = oh.id
          GROUP BY oh.id
          ORDER BY oh.created_at DESC
          LIMIT 500
        `);
        return res.status(200).json({ rows, total: rows.length });
      }

      default:
        return res.status(400).json({ error: 'Unknown action' });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[api/admin]', msg);
    return res.status(500).json({ error: msg });
  }
}
