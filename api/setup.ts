import { createPool } from '@vercel/postgres';
import fs from 'fs';
import path from 'path';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const pool = createPool();
const ADMIN_PIN = process.env.ADMIN_PIN || 'igrajse2025';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const auth = (req.headers.authorization ?? '').replace('Bearer ', '');
  if (auth !== ADMIN_PIN) return res.status(401).json({ error: 'Unauthorized' });

  const schemaPath = path.join(process.cwd(), 'supabase', 'schema.sql');
  if (!fs.existsSync(schemaPath)) {
    return res.status(500).json({ error: 'schema.sql not found at ' + schemaPath });
  }

  const sql = fs.readFileSync(schemaPath, 'utf-8');

  // Split on semicolons that end a statement (ignore inside strings/comments)
  const statements = sql
    .split(/;\s*$/m)
    .map(s => s.trim())
    .filter(s => s.length > 0 && !s.startsWith('--'));

  const results: { sql: string; ok: boolean; error?: string }[] = [];

  for (const stmt of statements) {
    try {
      await pool.query(stmt);
      results.push({ sql: stmt.slice(0, 80), ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ sql: stmt.slice(0, 80), ok: false, error: msg });
    }
  }

  const failed = results.filter(r => !r.ok);
  return res.status(200).json({
    total: results.length,
    ok: results.filter(r => r.ok).length,
    failed: failed.length,
    errors: failed.map(r => ({ sql: r.sql, error: r.error })),
    message: failed.length === 0 ? 'Schema applied successfully' : 'Schema applied with some errors (see errors[])',
  });
}
