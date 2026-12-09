import { createPool } from '@vercel/postgres';
import { parse } from 'csv-parse/sync';
import fs from 'fs';
import path from 'path';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const pool = createPool();
const ADMIN_PIN = process.env.ADMIN_PIN || 'igrajse2025';
const PAGE_SIZE = 250;

function parsePrice(raw: string): number {
  if (!raw) return 0;
  const match = String(raw).match(/[\d.,]+/);
  if (!match) return 0;
  return parseInt(match[0].replace(/\./g, '').replace(',', '.'), 10) || 0;
}

function slugify(text: string): string {
  const map: Record<string, string> = { č:'c',ć:'c',š:'s',ž:'z',đ:'dj',Č:'c',Ć:'c',Š:'s',Ž:'z',Đ:'dj' };
  return String(text)
    .replace(/[čćšžđČĆŠŽĐ]/g, m => map[m] || m)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 80);
}

type Row = Record<string, string>;

async function getOrCreateCategories(rows: Row[]): Promise<Map<string, number>> {
  // Try fetching existing first
  const existing = await pool.query('SELECT id, name FROM product_categories');
  const nameToId = new Map<string, number>(existing.rows.map((r: { id: number; name: string }) => [r.name, r.id]));

  // Collect all needed categories
  const catMap = new Map<string, { name: string; parent: string | null }>();
  for (const row of rows) {
    if (!row.kategorije) continue;
    const parts = row.kategorije.split(' | ').map((s: string) => s.trim());
    for (let i = 0; i < parts.length; i++) {
      if (!catMap.has(parts[i]))
        catMap.set(parts[i], { name: parts[i], parent: i > 0 ? parts[i - 1] : null });
    }
  }

  // Insert missing categories (parents first)
  const sorted = [...catMap.values()].sort((a, b) => {
    if (!a.parent && b.parent) return -1;
    if (a.parent && !b.parent) return 1;
    return 0;
  });

  for (const cat of sorted) {
    if (nameToId.has(cat.name)) continue;
    const parentId = cat.parent ? (nameToId.get(cat.parent) ?? null) : null;
    const res = await pool.query(
      `INSERT INTO product_categories (name, slug, parent_id, sort_order)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [cat.name, slugify(cat.name), parentId, nameToId.size]
    );
    if (res.rows[0]) nameToId.set(cat.name, res.rows[0].id);
  }

  return nameToId;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const auth = (req.headers.authorization ?? '').replace('Bearer ', '');
  if (auth !== ADMIN_PIN) return res.status(401).json({ error: 'Unauthorized' });

  const page = parseInt(String((req.body as Record<string, unknown>)?.page ?? '0'), 10) || 0;
  const reset = (req.body as Record<string, unknown>)?.reset === true;

  const csvPath = path.join(process.cwd(), 'products.csv');
  if (!fs.existsSync(csvPath)) {
    return res.status(500).json({ error: 'products.csv not found at ' + csvPath });
  }

  const allRows: Row[] = parse(fs.readFileSync(csvPath), {
    columns: true, skip_empty_lines: true, bom: true,
  });

  const totalPages = Math.ceil(allRows.length / PAGE_SIZE);

  // On page 0 with reset flag, clear existing product data
  if (page === 0 && reset) {
    for (const t of ['product_skus', 'product_variants', 'product_items', 'product_categories']) {
      await pool.query(`DELETE FROM ${t}`);
    }
    for (const t of ['product_categories', 'product_items', 'product_variants', 'product_skus']) {
      await pool.query(`ALTER SEQUENCE ${t}_id_seq RESTART WITH 1`).catch(() => {});
    }
  }

  const categoryMap = await getOrCreateCategories(allRows);

  const pageRows = allRows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  let inserted = 0;
  let failed = 0;

  // Insert products in parallel (pool handles concurrency)
  const tasks = pageRows.map(async (row) => {
    let categoryId: number | null = null;
    if (row.kategorije) {
      const cats = row.kategorije.split(' | ').map((s: string) => s.trim());
      categoryId = categoryMap.get(cats[cats.length - 1]) ?? null;
    }

    const imageUrls: string[] = [];
    if (row.glavna_slika?.trim()) imageUrls.push(row.glavna_slika.trim());
    if (row.sve_slike) {
      for (const u of row.sve_slike.split(' | ')) {
        const t = u.trim();
        if (t && !imageUrls.includes(t)) imageUrls.push(t);
      }
    }
    const media = imageUrls.map((url: string) => ({ url, type: 'image' }));

    let variantDetails: Record<string, unknown>[] = [];
    let variantsOptions: unknown = null;
    let attributes: unknown = null;
    try { variantDetails = row.variation_detalji_json ? JSON.parse(row.variation_detalji_json) : []; } catch { /* skip */ }
    try { variantsOptions = row.varijante_json ? JSON.parse(row.varijante_json) : null; } catch { /* skip */ }
    try { attributes = row.atributi_json ? JSON.parse(row.atributi_json) : null; } catch { /* skip */ }

    try {
      const r = await pool.query(
        `INSERT INTO product_items
          (name, slug, sku, brand, category_id, status, price, stock,
           discount_enabled, discount_price, short_description, description,
           media, attributes, variants_options, meta_title, meta_description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING id`,
        [
          row.naziv || 'Nepoznat proizvod',
          slugify(row.naziv || 'proizvod'),
          row.sku || null,
          row.brend || null,
          categoryId,
          row.na_stanju === 'da' ? 'active' : 'inactive',
          parsePrice(row.cena),
          row.na_stanju === 'da' ? 999 : 0,
          false,
          null,
          row.kratki_opis || null,
          row.dugi_opis || null,
          JSON.stringify(media),
          attributes ? JSON.stringify(attributes) : null,
          variantsOptions ? JSON.stringify(variantsOptions) : null,
          row.naziv || null,
          row.kratki_opis?.slice(0, 160) || null,
        ]
      );

      const productId = r.rows[0].id;

      if (row.sku) {
        await pool.query(
          `INSERT INTO product_skus (product_id, sku) VALUES ($1, $2)`,
          [productId, row.sku]
        ).catch(() => {});
      }

      for (const v of variantDetails) {
        await pool.query(
          `INSERT INTO product_variants (product_id, sku, price, stock, attributes, media)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [
            productId,
            v.sku || null,
            v.cena || 0,
            v.na_stanju ? 999 : 0,
            JSON.stringify(v.atributi || {}),
            JSON.stringify(v.slika ? [{ url: v.slika, type: 'image' }] : []),
          ]
        ).catch(() => {});
      }

      return true;
    } catch {
      return false;
    }
  });

  const results = await Promise.all(tasks);
  inserted = results.filter(Boolean).length;
  failed = results.filter(r => !r).length;

  const done = page >= totalPages - 1;
  return res.status(200).json({
    page,
    total_pages: totalPages,
    page_size: PAGE_SIZE,
    total_products: allRows.length,
    inserted,
    failed,
    done,
    next_page: done ? null : page + 1,
    message: done
      ? `All ${allRows.length} products imported.`
      : `Page ${page + 1}/${totalPages} done. Call with page=${page + 1} to continue.`,
  });
}
