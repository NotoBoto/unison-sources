// Compact Gutenberg catalog (§19.6): the builder on a small CSV, and the key rules the plugin relies on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalogLib, parseCsv, recordsByLang, indexLang, buildCatalog } from "../scripts/gutenberg-catalog.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lib = await loadCatalogLib();
let failures = 0;
const check = async (name, fn) => { try { await fn(); console.log("✓ " + name); } catch (e) { failures++; console.log("✗ " + name + "\n  " + e.message.split("\n").slice(0, 8).join("\n  ")); } };

const csv = fs.readFileSync(path.join(ROOT, "tests/fixtures/pg_catalog_sample.csv"), "utf8");
const rows = parseCsv(csv);

await check("CSV: BOM, quoted commas, quotes and newlines", () => {
  assert.equal(rows.length, 8);
  assert.equal(rows[0]["Text#"], "1342");
  assert.equal(rows[2].Title, "The United States Bill of Rights\nThe Ten Original Amendments");
  assert.equal(rows[4].Title, 'Bilingual "Reader"');
});

await check("authors: first name first, translators and editors left out, no dates", () => {
  assert.equal(lib.simplifyAuthors("Tolstoy, Leo, graf, 1828-1910; Maude, Aylmer, 1858-1938 [Translator]"), "Leo Tolstoy");
  assert.equal(lib.simplifyAuthors("Pushkin, Aleksandr Sergeevich, 1799-1837 [Author]; Doe, John [Editor]"), "Aleksandr Sergeevich Pushkin");
  assert.equal(lib.simplifyAuthors("United States"), "United States");
  assert.equal(lib.simplifyAuthors(""), "");
});

await check("words: folded, no stop words, no numbers; keys ASCII", () => {
  assert.deepEqual(lib.words("The Café of Émile, 1984 Vol. 2"), ["cafe", "emile"]);
  assert.deepEqual(lib.words("Сказки для детей"), ["сказки", "для", "детеи"]);
  assert.equal(lib.keyOf("prejudice", []), "pre");
  assert.equal(lib.keyOf("ox", []), "ox_");
  assert.equal(lib.keyOf("сказки", []), "u0441u043au0430");
  assert.equal(lib.keyOf("william", ["wil"]), "will");
  assert.equal(lib.keyOf("wil", ["wil"]), "wil_");
  assert.equal(lib.keyOf("ox", ["ox_"]), "ox_");
  // names Windows keeps for devices cannot be files there (aux.json): such keys get "_"
  assert.equal(lib.keyOf("auxiliary", []), "aux_");
  assert.equal(lib.keyOf("nullification", []), "nul_");
  assert.equal(lib.keyOf("con", ["con"]), "con_");
  assert.equal(lib.keyOf("com1x", ["com"]), "com1_");
  assert.equal(lib.keyOf("console", ["con"]), "cons");
  assert.equal(lib.key3("console"), "con");
});

await check("records: texts only, each listed language, sorted by title", () => {
  const by = recordsByLang(rows, lib);
  assert.deepEqual(by.en.map((r) => r[0]), [777, 1342, 9, 2600, 300]);
  assert.deepEqual(by.ru.map((r) => r[0]), [777, 5316]);
  assert.deepEqual(by.en.find((r) => r[0] === 9), [9, "The United States Bill of Rights The Ten Original Amendments", "United States", "1979"]);
});

await check("index: a book is in the file of every word of its title and authors", () => {
  const { files, split } = indexLang(recordsByLang(rows, lib).en, lib);
  assert.deepEqual(split, []);
  assert.deepEqual(files.get("pre").map((r) => r[0]), [1342]);
  assert.deepEqual(files.get("aus").map((r) => r[0]), [1342]);
  assert.deepEqual(files.get("tol").map((r) => r[0]), [2600]);
  assert.equal(files.get("mau"), undefined);                 // translators are not authors
  assert.deepEqual(files.get("caf").map((r) => r[0]), [300]);
  assert.equal(files.get("the"), undefined);
});

await check("build: files, meta.json and the packed copy", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "gutcat-"));
  try {
    const sample = path.join(out, "sample.csv");
    fs.writeFileSync(sample, csv);
    const { meta } = await buildCatalog({ out, csv: sample, withPopular: false });
    assert.deepEqual(Object.fromEntries(Object.entries(meta.langs).map(([l, m]) => [l, m.books])), { en: 5, ru: 2 });
    const pre = JSON.parse(fs.readFileSync(path.join(out, "data/gutenberg/en/pre.json"), "utf8"));
    assert.deepEqual(pre, [[1342, "Pride and Prejudice", "Jane Austen", "1998"]]);
    assert.ok(fs.existsSync(path.join(out, "data/gutenberg/ru/u0441u043au0430.json")));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, "data/gutenberg/en/popular.json"), "utf8")), []);
    assert.ok(fs.statSync(path.join(out, "data/gutenberg.tgz")).size > 100);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

console.log(failures ? `\n${failures} catalog test(s) failed` : "\nall catalog tests passed");
process.exit(failures ? 1 : 0);
