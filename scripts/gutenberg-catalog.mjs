// Builds the compact Gutenberg catalog (SOURCES_DESIGN.md §19.6) into site/data/gutenberg/ — see plugins/gutenberg/catalog.ts.
//
//   node scripts/gutenberg-catalog.mjs build [--csv pg_catalog.csv[.gz]] [--no-popular]   from Project Gutenberg's CSV feed
//   node scripts/gutenberg-catalog.mjs reuse                                             the copy already on GitHub Pages
//
// The Pages deploy replaces the whole site, so every publish must carry the catalog: CI builds it once a week and
// reuses the published copy (data/gutenberg.tgz) on other pushes. A failed download of the most-downloaded list keeps
// last week's list.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PAGES = "https://notoboto.github.io/unison-sources/";
const CSV_URL = "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz";
const GUTENDEX = "https://gutendex.com/books/";
const UA = "UnisonSources/0.1 (https://github.com/NotoBoto/unison)";
export const LANGS = ["en", "ru"];
const SPLIT_BYTES = 300 * 1024;        // a key file bigger than this is split by the 4th letter
const POPULAR = 500;

/** catalog.ts is TypeScript (bundled into the plugin): esbuild turns it into a module Node can import. */
export async function loadCatalogLib() {
  const r = await build({ entryPoints: [path.join(ROOT, "plugins/gutenberg/catalog.ts")], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "warning" });
  const tmp = path.join(ROOT, "tests/out", "catalog-lib.mjs");
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, r.outputFiles[0].text);
  return import(pathToFileURL(tmp).href + "?t=" + Date.now());
}

/** RFC 4180 CSV: quoted fields may hold commas, quotes ("") and newlines. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", i = 0, q = false;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = ""; rows.push(row); row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length >= head.length).map((r) => Object.fromEntries(head.map((h, k) => [h, r[k]])));
}

/** {lang: records} from the parsed CSV: texts only, a book in every language it lists. */
export function recordsByLang(rows, lib) {
  const out = Object.fromEntries(LANGS.map((l) => [l, []]));
  for (const r of rows) {
    if (r.Type !== "Text") continue;
    const id = Number(r["Text#"]);
    if (!Number.isInteger(id) || id <= 0) continue;
    const langs = String(r.Language || "").split(";").map((s) => s.trim());
    const rec = [id, String(r.Title || "").replace(/\s+/g, " ").trim(), lib.simplifyAuthors(String(r.Authors || "")), String(r.Issued || "").slice(0, 4)];
    if (!rec[1]) continue;
    for (const l of LANGS) if (langs.includes(l)) out[l].push(rec);
  }
  for (const l of LANGS) out[l].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] - b[0]));
  return out;
}

/** Key files of one language: {key: records}, and the 3-letter keys that had to be split. */
export function indexLang(records, lib) {
  const size = (recs) => recs.reduce((n, r) => n + JSON.stringify(r).length + 1, 2);
  const by3 = new Map();
  for (const r of records) {
    const ks = new Set(lib.recordWords(r).map((w) => lib.keyOf(w, [])));
    for (const k of ks) { if (!by3.has(k)) by3.set(k, []); by3.get(k).push(r); }
  }
  const split = [...by3.entries()].filter(([, recs]) => size(recs) > SPLIT_BYTES).map(([k]) => k).sort();
  const files = new Map();
  for (const r of records) {
    const ks = new Set(lib.recordWords(r).map((w) => lib.keyOf(w, split)));
    for (const k of ks) { if (!files.has(k)) files.set(k, []); files.get(k).push(r); }
  }
  return { files, split };
}

async function get(url, { timeoutMs = 120_000, tries = 3, binary = false } = {}) {
  let last;
  for (let t = 1; t <= tries; t++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return binary ? Buffer.from(await r.arrayBuffer()) : await r.text();
    } catch (e) { last = e; console.warn(`  ${url}: ${e.message} (try ${t}/${tries})`); }
  }
  throw new Error(`${url}: ${last && last.message}`);
}

/** Most downloaded books of a language, from Gutendex (its default order); records from our catalog. */
async function popular(lang, byId) {
  const out = [];
  for (let page = 1; out.length < POPULAR && page <= 40; page++) {
    const d = JSON.parse(await get(`${GUTENDEX}?languages=${lang}&page=${page}`, { timeoutMs: 180_000 }));
    for (const b of d.results || []) { const r = byId.get(b.id); if (r && !out.includes(r)) out.push(r); }
    if (!d.next) break;
  }
  return out.slice(0, POPULAR);
}

export async function buildCatalog({ out, csv, withPopular = true, previous = null }) {
  const lib = await loadCatalogLib();
  let text;
  if (csv) text = csv.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(csv)).toString("utf8") : fs.readFileSync(csv, "utf8");
  else text = zlib.gunzipSync(await get(CSV_URL, { binary: true })).toString("utf8");
  const byLang = recordsByLang(parseCsv(text), lib);
  const dir = path.join(out, "data/gutenberg");
  fs.rmSync(dir, { recursive: true, force: true });
  const meta = { format: 1, generated: new Date().toISOString().replace(/\.\d+Z$/, "Z"), langs: {} };
  let nfiles = 0;
  for (const lang of LANGS) {
    const recs = byLang[lang];
    const { files, split } = indexLang(recs, lib);
    fs.mkdirSync(path.join(dir, lang), { recursive: true });
    for (const [k, rs] of files) { fs.writeFileSync(path.join(dir, lang, k + ".json"), JSON.stringify(rs)); nfiles++; }
    let pop = [];
    if (withPopular) {
      try { pop = await popular(lang, new Map(recs.map((r) => [r[0], r]))); }
      catch (e) { console.warn(`popular ${lang}: ${e.message}`); pop = previous?.(lang) ?? []; if (pop.length) console.warn(`  kept the previous list (${pop.length})`); }
    }
    fs.writeFileSync(path.join(dir, lang, "popular.json"), JSON.stringify(pop));
    meta.langs[lang] = { books: recs.length, split };
    console.log(`${lang}: ${recs.length} books, ${files.size} key files (${split.length} split), ${pop.length} popular`);
  }
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 1) + "\n");
  pack(out);
  return { meta, files: nfiles };
}

/** data/gutenberg.tgz: the whole catalog in one file, so the next publish can reuse it. */
function pack(out) {
  execFileSync("tar", ["-czf", "data/gutenberg.tgz", "data/gutenberg"], { cwd: out });
}

export async function reuseCatalog({ out }) {
  const tgz = await get(PAGES + "data/gutenberg.tgz", { binary: true, timeoutMs: 300_000 });
  fs.mkdirSync(path.join(out, "data"), { recursive: true });
  fs.rmSync(path.join(out, "data/gutenberg"), { recursive: true, force: true });
  fs.writeFileSync(path.join(out, "data/gutenberg.tgz"), tgz);
  execFileSync("tar", ["-xzf", "data/gutenberg.tgz"], { cwd: out });
  const meta = JSON.parse(fs.readFileSync(path.join(out, "data/gutenberg/meta.json"), "utf8"));
  console.log(`reused the catalog of ${meta.generated}: ${Object.entries(meta.langs).map(([l, m]) => `${l} ${m.books}`).join(", ")}`);
  return meta;
}

/** Last week's most-downloaded list, from the published copy (when Gutendex does not answer). */
async function previousPopular() {
  const lists = {};
  for (const l of LANGS) { try { lists[l] = JSON.parse(await get(PAGES + `data/gutenberg/${l}/popular.json`, { tries: 2 })); } catch { lists[l] = []; } }
  return (l) => lists[l] || [];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const out = path.resolve(opt("--out") || path.join(ROOT, "site"));
  const mode = args[0];
  try {
    if (mode === "reuse") await reuseCatalog({ out });
    else if (mode === "build") {
      const withPopular = !args.includes("--no-popular");
      await buildCatalog({ out, csv: opt("--csv"), withPopular, previous: withPopular ? await previousPopular() : null });
    } else { console.error("usage: gutenberg-catalog.mjs build|reuse [--csv file] [--out dir] [--no-popular]"); process.exit(2); }
  } catch (e) { console.error(e.message || e); process.exit(1); }
}
