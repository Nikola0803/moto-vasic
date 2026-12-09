/**
 * Moto Vasić — Product Import (Neon Postgres)
 *
 * Setup:
 *   1. Copy POSTGRES_URL from Vercel project → Settings → Environment Variables
 *   2. Run:
 *      POSTGRES_URL="postgres://..." node import.mjs
 *
 * Images are kept as external URLs (moto-damjan.rs) — no upload needed.
 */

import { parse } from 'csv-parse/sync';
import fs from 'fs';

// ─── CONFIG ───────────────────────────────────────────────────
const POSTGRES_URL = process.env.POSTGRES_URL;
const CSV_PATH     = './products.csv';
const BATCH_SIZE   = 50;
// ──────────────────────────────────────────────────────────────

if (!POSTGRES_URL) {
  console.error('\n❌  POSTGRES_URL is not set!');
  console.error('    Export it from Vercel: Settings → Environment Variables\n');
  process.exit(1);
}

// Dynamic import of postgres (installed via @vercel/postgres dependency chain)
// Falls back to built-in pg if available
let sql;
try {
  const { createPool } = await import('@vercel/postgres');
  const pool = createPool({ connectionString: POSTGRES_URL });
  sql = async (query, params = []) => {
    const res = await pool.query(query, params);
    return res.rows;
  };
} catch {
  console.error('❌  Could not load @vercel/postgres. Make sure npm packages are installed.');
  process.exit(1);
}

// ─── HELPERS ─────────────────────────────────────────────────

function log(msg) {
  process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
}

function parsePrice(raw) {
  if (!raw) return 0;
  const match = String(raw).match(/[\d.,]+/);
  if (!match) return 0;
  return parseInt(match[0].replace(/\./g, '').replace(',', '.'), 10) || 0;
}

function slugify(text) {
  const map = { č:'c',ć:'c',š:'s',ž:'z',đ:'dj',Č:'c',Ć:'c',Š:'s',Ž:'z',Đ:'dj' };
  return String(text)
    .replace(/[čćšžđČĆŠŽĐ]/g, m => map[m] || m)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 80);
}

// ─── STEP 1: CLEAR ───────────────────────────────────────────

async function clearData() {
  log('Clearing existing data...');
  for (const t of ['product_skus', 'product_variants', 'product_items', 'product_categories']) {
    await sql(`DELETE FROM ${t} WHERE id > 0`);
    log(`  ✓ Cleared: ${t}`);
  }
  // Reset sequences
  for (const t of ['product_categories', 'product_items', 'product_variants', 'product_skus']) {
    await sql(`ALTER SEQUENCE ${t}_id_seq RESTART WITH 1`).catch(() => {});
  }
}

// ─── STEP 2: CATEGORIES ──────────────────────────────────────

async function insertCategories(rows) {
  log('Creating categories...');
  const catMap = new Map();

  for (const row of rows) {
    if (!row.kategorije) continue;
    const parts = row.kategorije.split(' | ').map(s => s.trim());
    for (let i = 0; i < parts.length; i++) {
      if (!catMap.has(parts[i]))
        catMap.set(parts[i], { name: parts[i], parent: i > 0 ? parts[i - 1] : null });
    }
  }

  const sorted = [...catMap.values()].sort((a, b) => {
    if (!a.parent && b.parent) return -1;
    if (a.parent && !b.parent) return 1;
    return 0;
  });

  const nameToId = new Map();
  let sortOrder = 0;

  for (const cat of sorted) {
    const parentId = cat.parent ? (nameToId.get(cat.parent) ?? null) : null;
    const rows = await sql(
      `INSERT INTO product_categories (name, slug, parent_id, sort_order)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [cat.name, slugify(cat.name), parentId, sortOrder++]
    );
    nameToId.set(cat.name, rows[0].id);
  }

  log(`✓ Categories: ${nameToId.size} created`);
  return nameToId;
}

// ─── STEP 3: PRODUCTS ────────────────────────────────────────

async function insertProducts(rows, categoryMap) {
  log(`Inserting ${rows.length} products...`);
  let totalInserted = 0, totalFailed = 0;

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);

    for (const row of batch) {
      let categoryId = null;
      if (row.kategorije) {
        const cats = row.kategorije.split(' | ').map(s => s.trim());
        categoryId = categoryMap.get(cats[cats.length - 1]) ?? null;
      }

      const imageUrls = [];
      if (row.glavna_slika?.trim()) imageUrls.push(row.glavna_slika.trim());
      if (row.sve_slike) {
        for (const u of row.sve_slike.split(' | ')) {
          const t = u.trim();
          if (t && !imageUrls.includes(t)) imageUrls.push(t);
        }
      }
      const media = imageUrls.map(url => ({ url, type: 'image' }));

      let variantDetails = [];
      let variantsOptions = null;
      let attributes = null;
      try { variantDetails = row.variation_detalji_json ? JSON.parse(row.variation_detalji_json) : []; } catch {}
      try { variantsOptions = row.varijante_json ? JSON.parse(row.varijante_json) : null; } catch {}
      try { attributes = row.atributi_json ? JSON.parse(row.atributi_json) : null; } catch {}

      try {
        const inserted = await sql(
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

        const productId = inserted[0].id;

        // SKU
        if (row.sku) {
          await sql(`INSERT INTO product_skus (product_id, sku) VALUES ($1, $2)`, [productId, row.sku])
            .catch(() => {});
        }

        // Variants
        for (const v of variantDetails) {
          await sql(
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

        totalInserted++;
      } catch (err) {
        totalFailed++;
        if (totalFailed <= 5) log(`  ⚠ Product fail: ${row.naziv} — ${err.message}`);
      }
    }

    if ((i + BATCH_SIZE) % 500 === 0 || i + BATCH_SIZE >= rows.length) {
      log(`  Products: ${totalInserted} inserted, ${totalFailed} failed`);
    }
  }

  log(`✓ Products done: ${totalInserted} inserted, ${totalFailed} failed`);
}

// ─── MAIN ────────────────────────────────────────────────────

async function main() {
  console.log('\n═══════════════════════════════════════════════');
  console.log('  Moto Vasić — Import to Neon Postgres');
  console.log('═══════════════════════════════════════════════\n');

  log('Loading CSV...');
  const rows = parse(fs.readFileSync(CSV_PATH), {
    columns: true, skip_empty_lines: true, bom: true,
  });
  log(`✓ CSV: ${rows.length} products`);

  await clearData();
  const categoryMap = await insertCategories(rows);
  await insertProducts(rows, categoryMap);

  console.log('\n═══════════════════════════════════════════════');
  console.log('  ✅  Import done!');
  console.log('═══════════════════════════════════════════════\n');

  process.exit(0);
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
