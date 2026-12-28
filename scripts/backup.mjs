/**
 * Full read-only backup of the Supabase project: tables, API schema,
 * auth users and storage (file list, optionally the files themselves).
 *
 *   SUPABASE_SERVICE_KEY=... node scripts/backup.mjs <out-dir>            # data + file list
 *   SUPABASE_SERVICE_KEY=... node scripts/backup.mjs <out-dir> --files    # + download files
 *
 * File downloads count against the Supabase egress quota, so check the
 * total size printed by the first run before using --files. Re-running
 * skips files already downloaded. The output holds customer data: never
 * commit it (this repository is public).
 */
import fs from "node:fs";
import path from "node:path";

const URL_BASE = process.env.SUPABASE_URL || "https://sfglamzkxetrhcfbthhb.supabase.co";
const KEY = process.env.SUPABASE_SERVICE_KEY;
const [outDir, flag] = process.argv.slice(2);
if (!KEY || !outDir) {
  console.error("Usage: SUPABASE_SERVICE_KEY=... node scripts/backup.mjs <out-dir> [--files]");
  process.exit(1);
}

// Legacy JWT keys also need the Authorization header; sb_secret_ keys do not.
const headers = { apikey: KEY, ...(KEY.startsWith("eyJ") ? { Authorization: `Bearer ${KEY}` } : {}) };
const failures = [];

// Network errors and 5xx are retried: every request here only reads.
async function api(route, init = {}) {
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(URL_BASE + route, { ...init, headers: { ...headers, ...init.headers } });
      if (res.status < 500 || attempt === 8) break;
    } catch (err) {
      if (attempt === 8) throw err;
    }
    await new Promise((done) => setTimeout(done, attempt * 3000));
  }
  if (!res.ok) throw new Error(`${route} -> HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}

function save(name, data) {
  const file = path.join(outDir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2));
}

async function backupTables() {
  const spec = await (await api("/rest/v1/")).json();
  save("api-schema.json", spec);
  const summary = {};
  for (const table of Object.keys(spec.definitions || {})) {
    try {
      const rows = [];
      let total = Infinity;
      // Advance by what came back: the server may cap a page below 1000.
      while (rows.length < total) {
        const order = spec.definitions[table].properties?.id ? "&order=id" : "";
        const res = await api(`/rest/v1/${table}?select=*${order}&offset=${rows.length}&limit=1000`, {
          headers: { Prefer: "count=exact" },
        });
        total = Number(res.headers.get("content-range")?.split("/")[1]);
        const page = await res.json();
        if (!page.length) break;
        rows.push(...page);
      }
      if (rows.length !== total) throw new Error(`got ${rows.length} of ${total} rows`);
      save(`tables/${table}.json`, rows);
      summary[table] = rows.length;
    } catch (err) {
      failures.push(`table ${table}: ${err.message}`);
    }
  }
  return summary;
}

async function backupUsers() {
  const users = [];
  for (let page = 1; ; page++) {
    const body = await (await api(`/auth/v1/admin/users?page=${page}&per_page=200`)).json();
    if (!body.users?.length) break;
    users.push(...body.users);
  }
  save("auth-users.json", users);
  return users.length;
}

async function listFolder(bucket, prefix, files) {
  for (let offset = 0; ; ) {
    const items = await (
      await api(`/storage/v1/object/list/${bucket}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: "name", order: "asc" } }),
      })
    ).json();
    if (!items.length) return;
    offset += items.length;
    for (const item of items) {
      const full = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) await listFolder(bucket, full, files);
      else files.push({ bucket, path: full, size: item.metadata?.size ?? 0, created_at: item.created_at });
    }
  }
}

async function backupStorage(download) {
  const buckets = await (await api("/storage/v1/bucket")).json();
  save("storage/buckets.json", buckets);
  const files = [];
  for (const b of buckets) await listFolder(b.name, "", files);
  save("storage/files.json", files);
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  console.log(`Storage: ${files.length} files, ${(bytes / 1e9).toFixed(2)} GB`);
  if (!download) return;

  const root = path.resolve(outDir, "storage");
  let done = 0;
  for (const f of files) {
    const target = path.resolve(root, f.bucket, f.path);
    if (!target.startsWith(root + path.sep)) {
      failures.push(`unsafe file name: ${f.bucket}/${f.path}`);
      continue;
    }
    if (fs.existsSync(target) && fs.statSync(target).size === f.size) continue;
    try {
      const encoded = f.path.split("/").map(encodeURIComponent).join("/");
      const res = await api(`/storage/v1/object/${f.bucket}/${encoded}`);
      save(path.join("storage", f.bucket, f.path), Buffer.from(await res.arrayBuffer()));
      if (++done % 200 === 0) console.log(`  downloaded ${done}`);
    } catch (err) {
      failures.push(err.message);
      if (err.message.includes("HTTP 402")) throw new Error("Egress quota hit again; stopping.");
    }
  }
}

const step = async (name, fn) => {
  try {
    const result = await fn();
    if (result !== undefined) console.log(`${name}:`, result);
  } catch (err) {
    failures.push(`${name}: ${err.message} ${err.cause?.message ?? ""}`.trim());
  }
};

await step("Tables", backupTables);
await step("Auth users", backupUsers);
await step("Storage", () => backupStorage(flag === "--files"));

if (failures.length) {
  save("failures.json", failures);
  console.error(`INCOMPLETE, ${failures.length} failure(s):\n` + failures.slice(0, 10).join("\n"));
  process.exit(1);
}
console.log("Done:", path.resolve(outDir));
