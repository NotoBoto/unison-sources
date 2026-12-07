// Project Gutenberg through mirrors and our own compact catalog. SOURCES_DESIGN.md §7, §19.6.
//
// Book id = the PG number ("1342"). Chapter id = the anchor at the chapter's start (stable when PG rebuilds its files),
// "s<k>" without one, "all" for a book in one piece.
// - Search and «popular»: the compact catalog CI builds into this repository's Pages (data/gutenberg/, catalog.ts).
//   Gutendex is not asked: it answers only from its cache, a miss takes a minute and more (§7).
// - Book card: the RDF record of the book (language, authors, subjects, summary) from the PG mirror.
// - Text: the book's HTML from a mirror, never from gutenberg.org pages (robot policy). Chapter borders are found in
//   the string (a whole book is up to 4 MB, too much for a DOM in 64 MB), only the chapter itself is parsed by core.
//   The host may keep the file between calls (`cacheable`), so a chapter does not download the book again.
// - The PG header, licence and footer (*** START / END OF …) never get into the text.

import manifest from "./manifest.json";
import { definePlugin, fetch, fail } from "../../lib/runtime";
import { parseChapterHtml, normalizeSpaces, parseUrl } from "../../lib/core";
import type { BookDetails, BookStub, ChapterStub, Filter, FilterValues, Lang, Manifest, Page } from "../../lib/types";
import type { FetchResponse } from "../../lib/types";
import { parseDocument, DomUtils } from "htmlparser2";
import { words, keyOf, recordWords, simplifyAuthors, fold } from "./catalog";
import type { CatalogMeta, CatalogRecord } from "./catalog";

const DATA = "https://notoboto.github.io/unison-sources/data/gutenberg/";
const MIRRORS = ["https://mirror.csclub.uwaterloo.ca/gutenberg/", "https://mirrors.xmission.com/gutenberg/"];
const PGLAF = ["https://gutenberg.pglaf.org/", "https://aleph.pglaf.org/"];      // these also carry cache/epub (RDF, covers)
const PAGE_SIZE = 30;
const LANG_TITLES: Record<string, string> = { en: "English", ru: "Русский" };

// ---- network ----

/** GET from the first place that answers; network errors and 5xx move on to the next one, 404 everywhere → null. */
async function firstOf(urls: string[], cacheable = false): Promise<FetchResponse | null> {
  let lastErr: unknown = null;
  let notFound = false;
  for (const url of urls) {
    let r: FetchResponse;
    try { r = await fetch(url, cacheable ? { cacheable: true } : {}); } catch (e) { lastErr = e; continue; }
    if (r.status === 200) return r;
    if (r.status === 404 || r.status === 410) { notFound = true; continue; }
    if (r.status === 429) fail("RATE_LIMITED", "429", url);
    lastErr = { code: "UNAVAILABLE", message: `HTTP ${r.status}`, url };
  }
  if (notFound && !lastErr) return null;
  if (lastErr && typeof lastErr === "object" && "code" in (lastErr as object)) throw lastErr;
  fail("UNAVAILABLE", String(lastErr), urls[0]);
}

async function json<T>(url: string): Promise<T | null> {
  const r = await firstOf([url], true);
  if (!r) return null;
  try { return JSON.parse(r.text) as T; } catch { fail("CHANGED_LAYOUT", "not JSON", url); }
}

const idOk = (id: string) => /^[1-9]\d{0,6}$/.test(id);
/** PG's folder of a book on mirrors: 1342 → 1/3/4/1342, 84 → 8/84, 5 → 0/5. */
function folder(id: string): string {
  if (id.length === 1) return "0/" + id;
  return id.slice(0, -1).split("").join("/") + "/" + id;
}
const htmlUrls = (id: string) => [
  ...MIRRORS.map((m) => `${m}${folder(id)}/${id}-h/${id}-h.htm`),
  `${PGLAF[0]}cache/epub/${id}/pg${id}-images.html`,
];
const cover = (id: string, size: "small" | "medium") => `${PGLAF[0]}cache/epub/${id}/pg${id}.cover.${size}.jpg`;

// ---- catalog ----

const langOf = (filters?: FilterValues): string => {
  const v = filters && filters.lang;
  return typeof v === "string" && LANG_TITLES[v] ? v : "en";
};

const stub = (r: CatalogRecord): BookStub => {
  const s: BookStub = { id: String(r[0]), title: r[1], cover: cover(String(r[0]), "small") };
  if (r[2]) s.author = r[2];
  return s;
};

function pageOf(recs: CatalogRecord[], page: number): Page<BookStub> {
  const from = (page - 1) * PAGE_SIZE;
  return { items: recs.slice(from, from + PAGE_SIZE).map(stub), hasNext: recs.length > from + PAGE_SIZE };
}

/** Records whose words start with every word of the query; best matches first. */
async function searchCatalog(q: string, lang: string): Promise<CatalogRecord[]> {
  const qw = words(q);
  if (!qw.length) return [];
  const meta = await json<CatalogMeta>(DATA + "meta.json");
  if (!meta || !meta.langs || !meta.langs[lang]) fail("CHANGED_LAYOUT", "catalog meta.json", DATA + "meta.json");
  const longest = qw.reduce((a, b) => (Array.from(b).length > Array.from(a).length ? b : a));
  const recs = (await json<CatalogRecord[]>(`${DATA}${lang}/${keyOf(longest, meta.langs[lang].split)}.json`)) || [];
  const fq = qw.join(" ");
  const scored: [number, CatalogRecord][] = [];
  for (const r of recs) {
    const rw = recordWords(r);
    if (!qw.every((w) => rw.some((x) => x.startsWith(w)))) continue;
    const tw = words(r[1]).join(" ");
    const score = tw === fq ? 0 : tw.startsWith(fq) ? 1 : qw.every((w) => words(r[1]).some((x) => x.startsWith(w))) ? 2 : 3;
    scored.push([score, r]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1][1].length - b[1][1].length || a[1][0] - b[1][0]);
  return scored.map((x) => x[1]);
}

// ---- RDF (book card) ----

function rdfDetails(id: string, xml: string): BookDetails {
  const doc = parseDocument(xml, { xmlMode: true, decodeEntities: true });
  const all = (name: string) => DomUtils.getElementsByTagName(name, doc.children, true);
  const text = (el: any) => normalizeSpaces(DomUtils.textContent(el));
  const ebook = all("pgterms:ebook")[0];
  if (!ebook) fail("CHANGED_LAYOUT", "RDF without pgterms:ebook");
  const title = all("dcterms:title").map(text)[0] || id;
  const agents = (rel: string) => all(rel).map((c) => DomUtils.getElementsByTagName("pgterms:name", [c], true).map(text)[0]).filter(Boolean) as string[];
  const authors = simplifyAuthors(agents("dcterms:creator").join("; "));
  const translators = simplifyAuthors(agents("marcrel:trl").join("; "));
  const langs = all("dcterms:language").map((l) => text(l)).filter(Boolean);
  const subjects: string[] = [];
  for (const s of all("dcterms:subject")) {
    const v = DomUtils.getElementsByTagName("rdf:value", [s], true).map(text)[0];
    const member = DomUtils.getElementsByTagName("dcam:memberOf", [s], true)[0];
    if (v && member && /LCSH/.test(member.attribs["rdf:resource"] || "")) for (const part of v.split(" -- ")) {
      const t = normalizeSpaces(part);
      if (t && !/^(fiction|juvenile fiction|history|biography)$/i.test(t) && !subjects.includes(t)) subjects.push(t);
    }
  }
  const summary = all("pgterms:marc520").map(text)[0];
  const d: BookDetails = {
    id, title: normalizeSpaces(title.replace(/\s*\n\s*/g, ". ")), tags: subjects.slice(0, 6), status: "completed",
    url: `https://www.gutenberg.org/ebooks/${id}`, license: "public-domain", cover: cover(id, "medium"),
  };
  if (authors) d.author = authors;
  if (translators) d.translator = translators;
  if (summary) d.description = summary.replace(/\s*\(This is an automatically generated summary\.\)\s*$/i, "");
  const lang = langs.find((l) => l === "en" || l === "ru");
  if (lang) d.lang = lang as Lang;
  return d;
}

// ---- chapters in the book's HTML ----

interface Seg { id: string; title: string; volume?: string; start: number; end: number }

const SKIP = /^(table of )?contents\.?$|^(list of )?illustrations\.?$|^index\.?$|^footnotes?\.?$|^notes\.?$|transcriber|^the end\.?$|^finis\.?$|^colophon\.?$/i;
const VOLUME = /^(book|part|volume|vol\.|act|section|canto|epilogue|first epilogue|second epilogue|часть|книга|том)\b/i;

/** The book between PG's "*** START OF …" and "*** END OF …" lines (or the whole <body>). */
function bookBody(html: string): string {
  const s = /\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG[^*]*\*\*\*/i.exec(html);
  let from = s ? s.index + s[0].length : html.search(/<body\b/i);
  if (from < 0) from = 0;
  const e = /\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG/i.exec(html.slice(from));
  let to = e ? from + e.index : html.length;
  // the line with the marker may be in a <p>/<div> that the cut leaves open or half-closed: drop up to the next tag start
  const gt = html.indexOf(">", from);
  if (s && gt > 0 && gt - from < 200 && html.slice(from, gt).indexOf("<") < 0) from = gt + 1;
  const lt = html.lastIndexOf("<", to);
  if (e && lt > from && to - lt < 200) to = lt;
  // old editions: the marker and "Produced by …" stand in a <pre> that closes after them
  const pre = html.slice(from, Math.min(to, from + 3000)).search(/<\/pre\s*>/i);
  if (s && pre >= 0 && !/<pre\b/i.test(html.slice(from, from + pre))) from += pre + html.slice(from + pre).indexOf(">") + 1;
  return html.slice(from, to).replace(/^(\s*(?:<[^>]+>\s*)*)(?:Produced by|E-?text prepared by|Transcribed by)\b[^<]*/i, "$1");
}

/** Page numbers, image captions, footnote marks — never part of the text; a one-letter picture is a drop cap. */
function clean(html: string): string {
  return html
    .replace(/<span\b[^>]*\bclass\s*=\s*["'][^"']*\b(pagenum|pageNum|caption|footnote|fnanchor)\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, "")
    .replace(/<div\b[^>]*\bclass\s*=\s*["'][^"']*\bcaption\b[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, "")
    .replace(/<img\b[^>]*\balt\s*=\s*["']([A-Za-zА-ЯЁа-яё])["'][^>]*>/g, "$1");
}

function headingText(html: string): string {
  return normalizeSpaces(DomUtils.textContent(parseDocument(clean(html), { decodeEntities: true })));
}

/** A chapter has paragraphs and some text besides its heading. Only its beginning is looked at: a book is up to
 *  several MB, and three replaces over every chapter took most of the time on a phone's small core. */
const PARA = /<p\b/gi;
const hasProse = (body: string, start: number, end: number, heading: string) => {
  PARA.lastIndex = start;
  const p = PARA.exec(body);
  if (!p || p.index >= end) return false;
  const t = body.slice(start, Math.min(end, start + 8000)).replace(/<[^>]*>/g, " ").replace(/&[a-z#0-9]+;/gi, "x").replace(/\s+/g, " ").trim();
  return t.length - heading.length > 120;
};

/** "STORY No. I." + "HOW THE HARE…" → "STORY No. I. HOW THE HARE…"; "BOOK ONE" + "CHAPTER I" → "BOOK ONE. CHAPTER I". */
function joinTitles(ts: string[]): string {
  return ts.filter(Boolean).reduce((a, t) => (!a ? t : /[.!?:;…]$/.test(a) ? a + " " + t : a + ". " + t), "");
}

function starts(body: string): number[] {
  const at = (re: RegExp) => { const out: number[] = []; let m: RegExpExecArray | null; while ((m = re.exec(body))) out.push(m.index); return out; };
  const divs = at(/<div\b[^>]*\bclass\s*=\s*["'][^"']*\bchapter\b[^"']*["'][^>]*>/gi);
  if (divs.length >= 2) return divs;
  for (const h of ["h2", "h3"]) { const hs = at(new RegExp("<" + h + "\\b", "gi")); if (hs.length >= 2) return hs; }
  return [];
}

/** Chapters of the book's body; with [stopAt], the scan ends at that chapter (chapter() needs only it). */
function segments(body: string, bookTitle: string, lang: string, stopAt?: string): Seg[] {
  const st = starts(body);
  // a book in one piece is named by its first heading (the <title> of old editions is a transliteration)
  const whole = () => {
    const h = /<h([1-3])\b[\s\S]*?<\/h\1\s*>/i.exec(body.slice(0, 20000));
    return [{ id: "all", title: (h && headingText(h[0])) || bookTitle, start: 0, end: body.length }];
  };
  if (!st.length) return whole();
  const segs: Seg[] = [];
  const seen = new Set<string>();
  let pending: string[] = [];
  let volume: string | undefined;
  for (let i = 0; i < st.length; i++) {
    const start = st[i], end = i + 1 < st.length ? st[i + 1] : body.length;
    const head = body.slice(start, Math.min(end, start + 4000));
    const hm = /<h([1-4])\b[\s\S]*?<\/h\1>/i.exec(head);
    const idm = /\bid\s*=\s*["']([^"']+)["']/.exec(head.slice(0, hm ? hm.index + hm[0].length : 1500));
    // a heading drawn as a picture leaves no text; an anchor like "PREFACE" or "LIST_OF_ILLUSTRATIONS" still names it
    const heading = (hm ? headingText(hm[0]) : "") || (idm && /^[A-Za-z][A-Za-z_]{3,}$/.test(idm[1]) ? idm[1].replace(/_/g, " ") : "");
    if (heading && SKIP.test(heading)) continue;
    if (!hasProse(body, start, end, heading)) {
      if (heading) { if (VOLUME.test(heading)) { volume = heading; pending = []; } else pending.push(heading); }
      continue;
    }
    let id = idm ? idm[1] : "s" + (segs.length + 1);
    if (id === "all" || seen.has(id)) id = id + "~" + (segs.length + 1);
    seen.add(id);
    const title = joinTitles([...pending, heading]) || (lang === "ru" ? "Глава " : "Chapter ") + (segs.length + 1);
    pending = [];
    const s: Seg = { id, title, start, end };
    if (volume) s.volume = volume;
    segs.push(s);
    if (id === stopAt) break;
  }
  return segs.length ? segs : whole();
}

const langOfText = (s: string): Lang => {
  const sample = s.slice(0, 20000);
  const cyr = (sample.match(/[А-Яа-яЁё]/g) || []).length, lat = (sample.match(/[A-Za-z]/g) || []).length;
  return cyr > lat ? "ru" : "en";
};

async function bookHtml(id: string): Promise<{ html: string; url: string }> {
  if (!idOk(id)) fail("NOT_FOUND", "bad book id " + id);
  const r = await firstOf(htmlUrls(id), true);
  if (!r) fail("NOT_FOUND", "no HTML edition of book " + id, `https://www.gutenberg.org/ebooks/${id}`);
  return { html: r.text, url: r.url };
}

function htmlTitle(html: string, id: string): string {
  const m = /<title>([\s\S]*?)<\/title>/i.exec(html.slice(0, 20000));
  const t = m ? normalizeSpaces(DomUtils.textContent(parseDocument(m[1], { decodeEntities: true }))) : "";
  return t.replace(/\s*\|\s*Project Gutenberg\s*$/i, "").replace(/^The Project Gutenberg e-?(?:book|text) of\s*/i, "").replace(/,\s*by\s.*$/i, "") || id;
}

definePlugin(manifest as Manifest, {
  async filters(): Promise<Filter[]> {
    return [{ id: "lang", title: "Язык", type: "select", options: Object.entries(LANG_TITLES).map(([id, title]) => ({ id, title })), default: "en" }];
  },

  async popular(page, filters) {
    return pageOf((await json<CatalogRecord[]>(`${DATA}${langOf(filters)}/popular.json`)) || [], page);
  },

  async search(q, page, filters) {
    return pageOf(await searchCatalog(q, langOf(filters)), page);
  },

  async details(id) {
    if (!idOk(id)) fail("NOT_FOUND", "bad book id " + id);
    const r = await firstOf(PGLAF.map((m) => `${m}cache/epub/${id}/pg${id}.rdf`), true);
    if (!r) fail("NOT_FOUND", "book " + id, `https://www.gutenberg.org/ebooks/${id}`);
    return rdfDetails(id, r.text);
  },

  async chapters(id): Promise<ChapterStub[]> {
    const { html } = await bookHtml(id);
    const body = bookBody(html);
    const lang = langOfText(body);
    const url = `https://www.gutenberg.org/ebooks/${id}`;
    return segments(body, htmlTitle(html, id), lang).map((s) => {
      const c: ChapterStub = { id: s.id, title: s.title, url };
      if (s.volume) c.volume = s.volume;
      return c;
    });
  },

  async chapter(id, chapterId) {
    const { html, url } = await bookHtml(id);
    const body = bookBody(html);
    const lang = langOfText(body);
    const segs = segments(body, htmlTitle(html, id), lang, chapterId);
    const s = segs.find((x) => x.id === chapterId);
    if (!s) fail("NOT_FOUND", `chapter ${chapterId} of book ${id}`);
    const part = clean(body.slice(s.start, s.end));
    const c = parseChapterHtml(part, { lang, baseUrl: url, fallbackTitle: s.title, dropClasses: ["toc", "pg-boilerplate", "fig-caption"] });
    // the list's title (it may carry a heading that stood alone before the chapter) is the chapter's title
    return { kind: "text", title: s.title, paras: c.paras, images: c.images };
  },

  async bookIdFromUrl(url) {
    const p = parseUrl(url);
    if (!p) return null;
    const host = p.host.replace(/^www\./, "");
    const path = p.pathname;
    let m: RegExpExecArray | null;
    if (host === "gutenberg.org") {
      if ((m = /^\/(?:ebooks|files|cache\/epub)\/(\d+)(?:[/.]|$)/.exec(path))) return idOk(m[1]) ? m[1] : null;
      return null;
    }
    if (manifest.domains.includes(host) && host !== "notoboto.github.io") {
      if ((m = /\/cache\/epub\/(\d+)\//.exec(path))) return idOk(m[1]) ? m[1] : null;
      if ((m = /\/(\d+)\/\1-h\//.exec(path)) || (m = /\/(?:\d\/)+(\d+)\/?(?:[^/]*)$/.exec(path))) return idOk(m[1]) ? m[1] : null;
    }
    return null;
  },
});
