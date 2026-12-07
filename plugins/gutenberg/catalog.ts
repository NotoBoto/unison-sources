// The compact Gutenberg catalog (SOURCES_DESIGN.md §19.6), shared by the plugin (search) and by
// scripts/gutenberg-catalog.mjs (CI builds the catalog). Both must split words and pick keys the same way.
//
// Layout on GitHub Pages, under <repo>/data/gutenberg/:
//   meta.json                {format, generated, langs: {<lang>: {books, split: [<key>…]}}}
//   <lang>/<key>.json        [[id, title, authors, year], …] — every book with a word (title or author) under <key>
//   <lang>/popular.json      the same records, most downloaded first
// A key is the first 3 letters of a word ("pri" for "prejudice"; a 2-letter word gives "xx_"). Keys whose file would
// be too big are split by the 4th letter; meta.json lists them. Letters outside a–z, 0–9 are written as "u" + 4 hex.
// A key named like a Windows device (aux, con, nul, prn, com1–9, lpt1–9) gets "_": Windows cannot read or copy aux.json.

export type CatalogRecord = [number, string, string, string];   // id, title, authors, year of release on PG

export interface CatalogMeta {
  format: 1;
  generated: string;
  langs: Record<string, { books: number; split: string[] }>;
}

/** Words that would put a book into a huge file and never narrow a search. */
export const STOP = new Set([
  "the", "a", "an", "of", "and", "in", "on", "to", "for", "with", "at", "by", "from", "or", "as", "is", "it", "its",
  "volume", "vol", "de", "la", "le", "el", "les", "des", "du", "und", "der", "die", "das", "и", "в", "на", "о", "об", "с", "к", "по",
]);

/** Lower case without diacritics (é → e, й → и): what users type is matched loosely. */
export function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");
}

/** Searchable words: folded, at least 2 letters, no stop words, no bare numbers. */
export function words(s: string): string[] {
  return fold(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

const enc = (chars: string[]) => chars.map((c) => (/^[a-z0-9]$/.test(c) ? c : "u" + c.codePointAt(0)!.toString(16).padStart(4, "0"))).join("");

const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const file = (k: string) => (DEVICE.test(k) ? k + "_" : k);

/** The 3-letter key of a word, as meta.json lists the split ones ("con", never "con_"). */
export function key3(word: string): string {
  const cs = Array.from(word);
  return cs.length >= 3 ? enc(cs.slice(0, 3)) : enc(cs) + "_";
}

/** The file a word lives in; [split] are the 3-letter keys ([key3]) split further by the 4th letter. */
export function keyOf(word: string, split: ReadonlySet<string> | readonly string[]): string {
  const cs = Array.from(word);
  const k3 = key3(word);
  const isSplit = Array.isArray(split) ? (split as readonly string[]).includes(k3) : (split as ReadonlySet<string>).has(k3);
  if (!isSplit || cs.length < 3) return file(k3);
  return cs.length >= 4 ? file(enc(cs.slice(0, 4))) : k3 + "_";
}

/** "Tolstoy, Leo, graf, 1828-1910; Maude, Louise, 1855-1939 [Translator]" → "Leo Tolstoy" (authors only, first name first). */
export function simplifyAuthors(a: string): string {
  const out: string[] = [];
  for (let p of a.split(";")) {
    p = p.trim();
    if (!p || /\[(?!Author\])[^\]]*\]/.test(p)) continue;          // editors, translators, illustrators…
    p = p.replace(/\s*\[[^\]]*\]/g, "");
    const parts = p.split(",").map((x) => x.trim()).filter((x) => x && !/^(\d|BCE|active|-|\?)/.test(x));
    const name = parts.length >= 2 ? parts[1] + " " + parts[0] : parts[0] || "";
    if (name && !out.includes(name)) out.push(name);
  }
  return out.join(", ");
}

/** Every word of a record, for the final filter of a search. */
export function recordWords(r: CatalogRecord): string[] {
  return words(r[1] + " " + r[2]);
}
