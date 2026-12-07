// LibriVox (librivox.org): public-domain audiobooks read by volunteers. SOURCES_DESIGN.md §7, mode C (audio, no text).
//
// Book id = LibriVox project id ("253"). Chapter id = section id ("124135"); chapter() returns the section's mp3.
// Lists and search go through the archive.org search API (collection "librivoxaudio"): the LibriVox API has no
// popularity order, no language filter and finds titles only by exact match or prefix. Every LibriVox item on
// archive.org carries the project id as `call_number`. Book details and sections come from the LibriVox API.
// Languages: English and Russian only (decision 7).

import manifest from "./manifest.json";
import { definePlugin, fetch, fail } from "../../lib/runtime";
import { query, parseUrl, normalizeSpaces } from "../../lib/core";
import type { BookDetails, BookStub, ChapterStub, Filter, FilterValues, Manifest, Page } from "../../lib/types";
import { parseDocument, DomUtils } from "htmlparser2";

const API = "https://librivox.org/api/feed/audiobooks";
const SEARCH = "https://archive.org/advancedsearch.php";
const PAGE_SIZE = 30;

// archive.org language codes of LibriVox items; LibriVox API names
const LANGS: Record<string, { ia: string; name: string; title: string }> = {
  en: { ia: "eng", name: "English", title: "English" },
  ru: { ia: "rus", name: "Russian", title: "Русский" },
};

async function getJson(url: string): Promise<any> {
  const r = await fetch(url);
  if (r.status === 429) fail("RATE_LIMITED", "429", url);
  if (r.status === 503 || r.status === 502) fail("UNAVAILABLE", `HTTP ${r.status}`, url);
  if (r.status !== 200) fail("NOT_FOUND", `HTTP ${r.status}`, url);
  try { return JSON.parse(r.text); } catch { fail("CHANGED_LAYOUT", "not JSON", url); }
}

const langOf = (filters?: FilterValues) => {
  const v = filters && filters.lang;
  return typeof v === "string" && LANGS[v] ? v : "en";
};

/** Words of a query for the archive.org search syntax (Lucene): letters and digits only, all required. */
function terms(q: string): string {
  const words = q.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter((w) => w && w !== "and" && w !== "or" && w !== "not");
  return words.join(" AND ");
}

const asText = (v: unknown): string | undefined =>
  Array.isArray(v) ? (v.length ? v.map(String).join(", ") : undefined) : v == null || v === "" ? undefined : String(v);

/** One page of LibriVox items from archive.org; items without a LibriVox id (collections) are skipped. */
async function items(q: string, page: number, sort: string | null): Promise<Page<BookStub>> {
  const params: Record<string, string | number> = { q, "fl[]": "call_number", rows: PAGE_SIZE, page, output: "json" };
  let url = SEARCH + "?" + query(params) + "&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=creator";
  if (sort) url += "&" + query({ "sort[]": sort });
  const d = await getJson(url);
  const resp = d && d.response;
  if (!resp || !Array.isArray(resp.docs)) fail("CHANGED_LAYOUT", "archive.org search: no docs", url);
  const seen = new Set<string>();
  const out: BookStub[] = [];
  for (const doc of resp.docs) {
    const id = asText(doc.call_number);
    if (!id || !/^\d+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const s: BookStub = { id, title: normalizeSpaces(asText(doc.title) || id) };
    const author = asText(doc.creator);
    if (author) s.author = normalizeSpaces(author);
    if (doc.identifier) s.cover = "https://archive.org/services/img/" + encodeURIComponent(String(doc.identifier));
    out.push(s);
  }
  return { items: out, hasNext: page * PAGE_SIZE < Number(resp.numFound || 0) };
}

const base = (lang: string | null) =>
  "collection:librivoxaudio AND language:(" + (lang ? LANGS[lang].ia : Object.values(LANGS).map((l) => l.ia).join(" OR ")) + ")";

async function book(id: string, fields: string): Promise<any> {
  if (!/^\d+$/.test(id)) fail("NOT_FOUND", "bad LibriVox id " + id);
  const url = API + "?" + query({ format: "json", extended: 1, coverart: 1, id, fields: "{" + fields + "}" });
  const d = await getJson(url);
  if (d && d.error) fail("NOT_FOUND", String(d.error), url);
  const b = d && Array.isArray(d.books) ? d.books[0] : null;
  if (!b) fail("CHANGED_LAYOUT", "LibriVox API: no book", url);
  return b;
}

/** Plain text of the HTML description: paragraphs (<p>, <br>) on their own lines. */
function htmlText(html: string): string {
  const doc = parseDocument(String(html).replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n"), { decodeEntities: true });
  return DomUtils.textContent(doc).split("\n").map(normalizeSpaces).filter(Boolean).join("\n");
}

const name = (p: any) => normalizeSpaces([p && p.first_name, p && p.last_name].filter(Boolean).join(" "));

function sortedSections(b: any): any[] {
  const s: any[] = Array.isArray(b.sections) ? b.sections.slice() : [];
  return s.sort((x, y) => Number(x.section_number) - Number(y.section_number));
}

const https = (u: string) => u.replace(/^http:\/\//, "https://");

definePlugin(manifest as Manifest, {
  async filters(): Promise<Filter[]> {
    return [{ id: "lang", title: "Язык", type: "select", options: Object.entries(LANGS).map(([id, l]) => ({ id, title: l.title })), default: "en" }];
  },

  async popular(page, filters) {
    return items(base(langOf(filters)), page, "downloads desc");
  },

  async latest(page) {
    return items(base(null), page, "addeddate desc");
  },

  async search(q, page, filters) {
    const t = terms(q);
    if (!t) return { items: [], hasNext: false };
    return items(base(langOf(filters)) + " AND (title:(" + t + ") OR creator:(" + t + "))", page, null);
  },

  async details(id): Promise<BookDetails> {
    const b = await book(id, "id,title,description,language,authors,translators,genres,coverart_jpg,url_librivox,sections");
    const readers: string[] = [];
    for (const s of sortedSections(b)) for (const r of (Array.isArray(s.readers) ? s.readers : [])) {
      const n = normalizeSpaces(String(r.display_name || ""));
      if (n && !readers.includes(n)) readers.push(n);
    }
    const desc = [b.description ? htmlText(b.description) : "",
      readers.length ? "Читают: " + readers.slice(0, 6).join(", ") + (readers.length > 6 ? " и другие" : "") : ""].filter(Boolean).join("\n\n");
    const lang = Object.keys(LANGS).find((k) => LANGS[k].name === b.language);
    const d: BookDetails = {
      id: String(b.id), title: normalizeSpaces(String(b.title || id)), tags: (Array.isArray(b.genres) ? b.genres : []).map((g: any) => normalizeSpaces(String(g.name))).filter(Boolean),
      status: "completed", url: https(String(b.url_librivox || "https://librivox.org/")), license: "public-domain",
    };
    const authors = (Array.isArray(b.authors) ? b.authors : []).map(name).filter(Boolean);
    if (authors.length) d.author = authors.join(", ");
    const translators = (Array.isArray(b.translators) ? b.translators : []).map(name).filter(Boolean);
    if (translators.length) d.translator = translators.join(", ");
    if (b.coverart_jpg) d.cover = https(String(b.coverart_jpg));
    if (desc) d.description = desc;
    if (lang) d.lang = lang as BookDetails["lang"];
    return d;
  },

  async chapters(id): Promise<ChapterStub[]> {
    const b = await book(id, "id,url_librivox,sections");
    const url = https(String(b.url_librivox || "https://librivox.org/"));
    return sortedSections(b).map((s) => {
      const c: ChapterStub = { id: String(s.id), title: normalizeSpaces(String(s.title || "")) || "Часть " + s.section_number, url };
      const t = Number(s.playtime);
      if (t > 0) c.duration = t;
      return c;
    });
  },

  async chapter(id, chapterId) {
    const b = await book(id, "id,sections");
    const s = sortedSections(b).find((x) => String(x.id) === chapterId);
    if (!s) fail("NOT_FOUND", `section ${chapterId} of ${id}`);
    if (!s.listen_url) fail("NOT_FOUND", `section ${chapterId} has no audio`);
    const t = Number(s.playtime);
    return t > 0 ? { kind: "audio", url: https(String(s.listen_url)), duration: t, mime: "audio/mpeg" }
      : { kind: "audio", url: https(String(s.listen_url)), mime: "audio/mpeg" };
  },

  async bookIdFromUrl(url) {
    const p = parseUrl(url);
    if (!p) return null;
    const host = p.host.replace(/^www\./, "");
    if (host === "librivox.org") {
      const m = /^\/api\/feed\/audiobooks\/?.*[?&]id=(\d+)/.exec(p.pathname + p.search);
      if (m) return m[1];
      if (!/^\/[a-z0-9-]+\/?$/i.test(p.pathname) || /^\/(search|reader|author|group|genre|api)\b/.test(p.pathname)) return null;
      const r = await fetch("https://librivox.org" + p.pathname.replace(/\/?$/, "/"));
      if (r.status === 404) return null;
      if (r.status !== 200) fail("NOT_FOUND", `HTTP ${r.status}`, url);
      const id = /librivox\.org\/rss\/(\d+)/.exec(r.text);
      return id ? id[1] : null;
    }
    if (host === "archive.org") {
      const m = /^\/details\/([^/?#]+)/.exec(p.pathname);
      if (!m) return null;
      const d = await getJson("https://archive.org/metadata/" + m[1] + "/metadata/call_number");
      const v = d && asText(d.result);
      return v && /^\d+$/.test(v) ? v : null;
    }
    return null;
  },
});
