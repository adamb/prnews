import * as he from 'he';
import { detectSpanish, plain, publisherPlaceholder, safeUrl, summary, type Item } from './parse';
import { classify } from './sections';
import type { Source } from './sources';

/**
 * Tu Noticia PR (https://www.tunoticiapr.com) ships no usable news RSS: /rss.xml
 * carries one static app-promotion item and all 19 /sitemap.xml child sitemaps answer
 * HTTP 500 (verified 2026-11-29, docs/tunoticiapr-source.md). The only public
 * listing is the homepage HTML, so this bounded adapter reads the card metadata the
 * homepage already shows (headline, optional excerpt, thumbnail, timestamp, link)
 * and never fetches or copies article bodies.
 *
 * `files` stays empty, like diasporaSources: scripts/seed.ts and test/feeds.test.ts
 * run the XML parseFeed over source.files, which must never see this HTML.
 */
export const tunoticiaprSource = 'tunoticiapr';
export const tunoticiaprFeed = 'https://www.tunoticiapr.com/';
export const tunoticiaprSources: Source[] = [
 { id: 'tunoticiapr', name: 'Tu Noticia PR', homepage: 'https://www.tunoticiapr.com', files: [] },
];
// One endpoint only. Mixing the homepage with category pages would make the same
// URL's excerpt oscillate between scans and wipe its cached translation.
export const tunoticiaprFeeds: Record<string, string[]> = { tunoticiapr: [tunoticiaprFeed] };

/** Bounds against oversized or malformed publisher HTML (live homepage is ~70 KB / 48 cards). */
const MAX_HTML_CHARS = 1_000_000;
const MAX_ARTICLES = 200;
const MAX_CARD_CHARS = 16_384;

const MONTHS: Record<string, number> = {
 enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5, julio: 6, agosto: 7,
 septiembre: 8, setiembre: 8, octubre: 9, noviembre: 10, diciembre: 11,
};
const DATE = /^([a-z]+)\s+(\d{1,2})\s*,\s*(\d{4})\s*\/\s*(\d{1,2}):(\d{2})\s*(am|pm)$/;
/**
 * "Noviembre 29,2026 / 7:43pm" or "Noviembre 22, 2026 / 12:09 pm" (Atlantic Standard
 * Time, UTC-4 all year in Puerto Rico) to epoch milliseconds, or NaN when the text is
 * not a real calendar moment. A day or hour that would roll into another month is
 * rejected, never normalized.
 */
export function parseTuNoticiaPrDate(raw: string): number {
 const folded = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
 const match = DATE.exec(folded);
 if (!match) return NaN;
 const month = MONTHS[match[1]];
 if (month === undefined) return NaN;
 const day = Number(match[2]), year = Number(match[3]), hour12 = Number(match[4]), minute = Number(match[5]);
 if (hour12 < 1 || hour12 > 12 || minute > 59) return NaN;
 const hour = (hour12 % 12) + (match[6] === 'pm' ? 12 : 0);
 const local = new Date(Date.UTC(year, month, day, hour, minute));
 if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month || local.getUTCDate() !== day) return NaN;
 return Date.UTC(year, month, day, hour + 4, minute, 0);
}

const SITE = 'https://www.tunoticiapr.com';
const TV = 'https://www.tunoticiatv.com';
const PR_HOSTS = new Set(['tunoticiapr.com', 'www.tunoticiapr.com']);
const TV_HOSTS = new Set(['tunoticiatv.com', 'www.tunoticiatv.com']);
const DISALLOWED_SECTIONS = new Set(['anuncios', 'cms']);

function cleanStoryUrl(base: string, pathname: string, search: string): string {
 const out = new URL(pathname + search, base);
 out.hash = '';
 for (const key of [...out.searchParams.keys()]) if (/^utm_/i.test(key) || key === 'fbclid') out.searchParams.delete(key);
 out.pathname = out.pathname.replace(/\/+$/, '') || '/';
 return out.href;
}

/**
 * Canonical https URL of a card's article, or '' when the link is not one of the
 * site's own stories: a tunoticiatv.com video (/video/<id>, no trailing slash — the
 * slash form answers Page Not Found) or a tunoticiapr.com /<section>/<id> story.
 * Category/term pages, /anuncios/ promotions, robots-disallowed /cms/ paths and
 * third-party links are rejected. HTML entities are decoded exactly once.
 */
export function normalizeTuNoticiaPrUrl(rawHref: string): string {
 const decoded = he.decode(rawHref, { isAttributeValue: true }).trim();
 if (!decoded) return '';
 let url: URL;
 try { url = new URL(decoded, tunoticiaprFeed); } catch { return ''; }
 if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return '';
 if (TV_HOSTS.has(url.hostname)) {
  const id = /^\/video\/(\d+)(?:[-/].*)?$/.exec(url.pathname)?.[1];
  return id ? cleanStoryUrl(TV, `/video/${id}`, '') : '';
 }
 if (!PR_HOSTS.has(url.hostname)) return '';
 const story = /^\/([^/]+)\/(\d+)(?:--[^/]*)?\/?$/.exec(url.pathname);
 if (!story) return '';
 let section = story[1];
 try { section = decodeURIComponent(section); } catch { /* A malformed escape is compared as written. */ }
 if (DISALLOWED_SECTIONS.has(section.toLowerCase())) return '';
 return cleanStoryUrl(SITE, url.pathname, url.search);
}

/** Stable story key for deduplicating same-story cards with different headline slugs or section casing. */
function storyKey(url: string): string {
 try {
  const u = new URL(url);
  if (u.hostname === 'www.tunoticiatv.com') {
   const id = /^\/video\/(\d+)$/.exec(u.pathname)?.[1];
   return id ? `tv:${id}` : url;
  }
  const id = /^\/[^/]+\/(\d+)(?:--|$)/.exec(u.pathname)?.[1];
  return id ? `pr:${id}` : url;
 } catch { return url; }
}

/** Linear tag-level scan for a <div class="... name ..."> element, balancing nested <div>s. */
function findDivByClass(html: string, name: string): { found: boolean; inner: string } {
 const lower = html.toLowerCase();
 const target = name.toLowerCase();
 let pos = 0;
 while (pos < lower.length) {
  const open = lower.indexOf('<div', pos);
  if (open < 0) return { found: false, inner: '' };
  const after = lower[open + 4];
  if (after && !/[\s/>]/.test(after)) { pos = open + 4; continue; }
  const gt = html.indexOf('>', open + 4);
  if (gt < 0) return { found: false, inner: '' };
  const attrs = html.slice(open + 4, gt);
  const classMatch = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const classes = (classMatch?.[1] ?? classMatch?.[2] ?? '').toLowerCase().split(/\s+/);
  if (classes.includes(target)) {
   let depth = 1;
   let scan = gt + 1;
   while (scan < lower.length) {
    const close = lower.indexOf('</div>', scan);
    if (close < 0) return { found: false, inner: '' };
    let nested = lower.indexOf('<div', scan);
    while (nested >= 0 && nested < close) {
     const nestedAfter = lower[nested + 4];
     if (!nestedAfter || /[\s/>]/.test(nestedAfter)) {
      const nestedGt = html.indexOf('>', nested + 4);
      if (nestedGt < 0) return { found: false, inner: '' };
      if (nestedGt < close) depth++;
      nested = nestedGt + 1;
      break;
     }
     nested = lower.indexOf('<div', nested + 4);
    }
    if (nested >= 0 && nested < close) { scan = nested; continue; }
    depth--;
    if (depth === 0) return { found: true, inner: html.slice(gt + 1, close) };
    scan = close + 6;
   }
   return { found: false, inner: '' };
  }
  pos = gt + 1;
 }
 return { found: false, inner: '' };
}

const ATTR_END = /\s*(?:\/>|>)/y;
const NEXT_ATTR = /\s+[a-zA-Z_:][\w:.-]*\s*=/y;
function isAttrBoundary(tag: string, pos: number): boolean {
 ATTR_END.lastIndex = pos;
 if (ATTR_END.test(tag)) return true;
 NEXT_ATTR.lastIndex = pos;
 return NEXT_ATTR.test(tag);
}

/**
 * Raw (undecoded) href attribute of the first <a> tag in a card. The site writes
 * headlines straight into the attribute, so bare `"` characters inside the value are
 * common; scanning linearly inside the isolated opening tag ends the value at the
 * first quote followed by another attribute or the end of the tag.
 */
function cardHref(html: string): string {
 const lower = html.toLowerCase();
 let pos = 0;
 while (pos < lower.length) {
  const open = lower.indexOf('<a', pos);
  if (open < 0) return '';
  const after = lower[open + 2];
  if (after && !/[\s/>]/.test(after)) { pos = open + 2; continue; }
  const gt = html.indexOf('>', open + 2);
  if (gt < 0 || gt - open > MAX_CARD_CHARS) return '';
  const tag = html.slice(open, gt + 1);
  const hrefMatch = /\shref\s*=\s*(["'])/i.exec(tag);
  if (!hrefMatch) { pos = gt + 1; continue; }
  const quote = hrefMatch[1];
  const start = hrefMatch.index + hrefMatch[0].length;
  for (let i = start; i < tag.length; i++) {
   if (tag[i] === quote && isAttrBoundary(tag, i + 1)) return tag.slice(start, i).trim();
  }
  return '';
 }
 return '';
}

function cardImage(html: string): string {
 const lower = html.toLowerCase();
 let pos = 0;
 while (pos < lower.length) {
  const open = lower.indexOf('<img', pos);
  if (open < 0) return '';
  const after = lower[open + 4];
  if (after && !/[\s/>]/.test(after)) { pos = open + 4; continue; }
  const gt = html.indexOf('>', open + 4);
  if (gt < 0) return '';
  const attrs = html.slice(open + 4, gt);
  const srcMatch = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const raw = srcMatch?.[1] ?? srcMatch?.[2] ?? '';
  if (raw) {
   const url = safeUrl(raw, tunoticiaprFeed);
   if (url && !publisherPlaceholder(url)) return url;
  }
  pos = gt + 1;
 }
 return '';
}

/** Extract bounded <article> blocks linearly so hostile HTML cannot trigger quadratic backtracking. */
function extractArticles(html: string): string[] {
 const lower = html.toLowerCase();
 const blocks: string[] = [];
 let pos = 0;
 while (pos < lower.length && blocks.length < MAX_ARTICLES) {
  const open = lower.indexOf('<article', pos);
  if (open < 0) break;
  const after = lower[open + 8];
  if (after && !/[\s/>]/.test(after)) { pos = open + 8; continue; }
  const gt = html.indexOf('>', open + 8);
  if (gt < 0) break;
  const close = lower.indexOf('</article>', gt + 1);
  if (close < 0) break;
  let bodyStart = gt + 1;
  let innerScan = bodyStart;
  while (innerScan < close) {
   const nextOpen = lower.indexOf('<article', innerScan);
   if (nextOpen < 0 || nextOpen >= close) break;
   const nextAfter = lower[nextOpen + 8];
   if (nextAfter && !/[\s/>]/.test(nextAfter)) { innerScan = nextOpen + 8; continue; }
   const nextGt = html.indexOf('>', nextOpen + 8);
   if (nextGt < 0 || nextGt >= close) break;
   bodyStart = nextGt + 1;
   innerScan = bodyStart;
  }
  if (close - bodyStart <= MAX_CARD_CHARS) blocks.push(html.slice(bodyStart, close));
  pos = close + 10;
 }
 return blocks;
}

/** Homepage cards to items. Returns [] when no valid card is present or input exceeds bounds so the scan fails loudly. */
export function parseTuNoticiaPr(html: string, seen: number): Item[] {
 if (html.length > MAX_HTML_CHARS) return [];
 const cards: { url: string; title: string; dek: string; image: string; date: number }[] = [];
 const taken = new Set<string>();
 const dateCounts = new Map<number, number>();
 for (const rawBlock of extractArticles(html)) {
  // The site ships each card inside an HTML comment (lazy loading); unwrap it.
  const block = rawBlock.replace(/<!--|-->/g, '');
  const titleDiv = findDivByClass(block, 'titulo');
  if (!findDivByClass(block, 'nota').found && !titleDiv.found) continue;
  const title = plain(titleDiv.inner);
  const url = normalizeTuNoticiaPrUrl(cardHref(block));
  const key = url ? storyKey(url) : '';
  if (!title || !url || taken.has(url) || taken.has(key)) continue;
  taken.add(url);
  taken.add(key);
  const date = parseTuNoticiaPrDate(plain(findDivByClass(block, 'fechahora').inner));
  if (Number.isFinite(date)) dateCounts.set(date, (dateCounts.get(date) ?? 0) + 1);
  cards.push({
   url, title, dek: summary(findDivByClass(block, 'info').inner), image: cardImage(block), date,
  });
 }
 return cards.map(card => {
  const observed = !Number.isFinite(card.date) || card.date > seen || (dateCounts.get(card.date) ?? 0) > 5;
  const originalLanguage = detectSpanish(card.title, card.dek);
  return {
   url: card.url, source: tunoticiaprSource, title: card.title, summary: card.dek, image: card.image,
   time: observed ? seen : card.date, observed, ...classify(card.url, [], card.title + ' ' + card.dek, tunoticiaprSource),
   ...(originalLanguage ? { originalLanguage } : {}),
  };
 });
}
