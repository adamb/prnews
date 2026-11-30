/**
 * Jay Fonseca (https://jayfonseca.com), breaking news only. The publisher is a
 * headless WordPress site whose public RSS lives on api.jayfonseca.com; the
 * feed mixes written news posts with daily podcast episodes and YouTube video
 * posts, so only written breaking-news prose is kept. See docs/jayfonseca-source.md.
 *
 * Everything here is pure: the registry entries, the URL normalizer, the
 * keep/skip predicate and the feed parser used by src/ingest.ts.
 */
import { XMLParser } from 'fast-xml-parser';
import * as he from 'he';
import { detectSpanish, plain, publisherPlaceholder, safeUrl, summary, type Item } from './parse';
import { classify } from './sections';
import type { Source } from './sources';

export const jayfonsecaSource = 'jayfonseca';
export const jayfonsecaFeed = 'https://api.jayfonseca.com/feed/';
/** `files` stays empty (like the diaspora outlets): scripts/seed.ts must not add this source to the XML snapshot. */
export const jayfonsecaSources: Source[] = [{ id: 'jayfonseca', name: 'Jay Fonseca', homepage: 'https://jayfonseca.com', files: [] }];
export const jayfonsecaFeeds: Record<string, string[]> = { jayfonseca: [jayfonsecaFeed] };

const SITE = 'https://jayfonseca.com';
const HOSTS = new Set(['api.jayfonseca.com', 'jayfonseca.com', 'www.jayfonseca.com']);
const BLOCKED_PATHS = /^\/(?:(?:briefing|podcast|podcasts|categoria|category|author|tag|tema|tienda|habla-con-jay|suscribirse)(?:\/|$)|podcast-las-noticias-con-calle(?:[-/]|$))/i;

/** Lowercased, accent-folded text for stable matching. */
const fold = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * Article URLs on the publisher's own hosts, rewritten to the public canonical
 * https://jayfonseca.com/<slug> (no trailing slash: that form 308-redirects).
 * Decodes entities once (`isAttributeValue`) to avoid double-decoding query
 * parameters, strips tracking params, and rejects non-article sections.
 */
export function normalizeJayFonsecaUrl(rawLink: string): string {
 let parsed: URL;
 try { parsed = new URL(he.decode(String(rawLink ?? ''), { isAttributeValue: true }).trim()); } catch { return ''; }
 if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.port || !HOSTS.has(parsed.hostname.toLowerCase())) return '';
 const url = new URL(SITE);
 url.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
 url.search = parsed.search;
 for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key) || key === 'fbclid') url.searchParams.delete(key);
 if (url.pathname === '/' || BLOCKED_PATHS.test(url.pathname)) return '';
 return url.href;
}

const SHOW_CATEGORIES = new Set(['podcasts', 'podcast', 'recursos humanos con calle', 'economia con calle', 'abogados con calle', 'mascotas con calle', 'empresarismo con calle', 'cannabis 101', 'catedra extendida', 'la dieta empieza el lunes', 'el arte de la guerra', 'el nuevo orden mundial']);
const ROUNDUP_TITLE = /^(?:vea\s+aqui\s+el\s+resumen\s+de\s+)?(?:las\s+)?noticias\s+con\s+calle\s+del?\b/i;
const AUDIO_EMBED = /spotify\.com|podcasts\.apple\.com|anchor\.fm|buzzsprout\.com|megaphone\.fm|simplecast\.com|wp-block-embed-spotify|wp-block-audio|<audio\b/i;
const VIDEO_EMBED = /wp-block-embed-youtube|is-provider-youtube|youtube\.com\/embed\/|youtube-nocookie\.com\/embed\/|youtu\.be\/|facebook\.com\/plugins\/video|wp-block-embed-facebook|tiktok\.com\/embed|player\.vimeo\.com/i;
const PROMOS = [
 /\b(?:unete|suscribete|inscribete)\s+a\s+(?:la\s+catedra|nuestro\s+canal|mi\s+canal|youtube|patreon)\b/i,
 /\b(?:canal\s+premium\s+de\s+jay\s+fonseca|miembro\s+del\s+canal\s+premium|youtube\/catedraextendida|catedra\s+extendida|los\s+datos\s+con\s+jay\s+fonseca)\b/i,
 /\b(?:rifaremos|sorteo\s+de)\b[\s\S]{0,80}\b(?:boletos|merch)\b/i,
 /\b(?:nuevo\s+episodio|escucha\s+(?:el|nuestro)\s+podcast|en\s+spotify\s+y\s+apple\s+podcasts)\b/i,
];

export interface JayFonsecaCandidate { url: string; title: string; categories: string[]; description: string; contentEncoded: string; hasAudioEnclosure?: boolean }

/** True only for a written breaking-news post: not a podcast, not a video, not a channel promo. */
export function isJayFonsecaBreakingNews(candidate: JayFonsecaCandidate): boolean {
 if (!normalizeJayFonsecaUrl(candidate.url) || candidate.hasAudioEnclosure === true) return false;
 // "Noticias con Calle" alone cannot decide: written breaking-news posts carry it too.
 if (candidate.categories.some(category => SHOW_CATEGORIES.has(fold(category).replace(/\s+/g, ' ').trim()))) return false;
 const title = fold(candidate.title).replace(/\s+/g, ' ').trim();
 if (ROUNDUP_TITLE.test(title)) return false;
 const markup = `${candidate.description}\n${candidate.contentEncoded}`;
 if (AUDIO_EMBED.test(markup)) return false;
 const excerpt = plain(candidate.description), prose = plain(candidate.contentEncoded);
 if (VIDEO_EMBED.test(markup) && (prose.length < 250 || !excerpt)) return false;
 const body = fold(`${excerpt} ${prose}`);
 if (PROMOS.some(rule => rule.test(title) || rule.test(body))) return false;
 return excerpt.length >= 20 || prose.length >= 80;
}

const list = (x: any): any[] => x == null ? [] : Array.isArray(x) ? x : [x];
const str = (x: any): string => typeof x === 'string' ? x : typeof x === 'number' ? String(x) : x?.['#text'] ?? '';
const MAX_HTML_SCAN = 1_000_000;
const MAX_IMG_TAGS = 500;
const MAX_TAG_CHARS = 8_192;

function parseImgTag(tag: string): { src: string; isSmiley: boolean } {
 let i = 0, src = '', isSmiley = false;
 while (i < tag.length) {
  while (i < tag.length && /[\s/]/.test(tag[i])) i++;
  const nameStart = i;
  while (i < tag.length && !/[\s=/>]/.test(tag[i])) i++;
  const name = tag.slice(nameStart, i).toLowerCase();
  if (!name) break;
  while (i < tag.length && /\s/.test(tag[i])) i++;
  if (tag[i] !== '=') continue;
  i++;
  while (i < tag.length && /\s/.test(tag[i])) i++;
  let val = '';
  if (tag[i] === '"' || tag[i] === "'") {
   const q = tag[i++];
   const valStart = i;
   while (i < tag.length && tag[i] !== q) i++;
   val = tag.slice(valStart, i);
   if (tag[i] === q) i++;
  } else {
   const valStart = i;
   while (i < tag.length && !/[\s>]/.test(tag[i])) i++;
   val = tag.slice(valStart, i);
  }
  if (name === 'src' && !src) src = val;
  else if (name === 'class' && val.trim().toLowerCase().split(/\s+/).includes('wp-smiley')) isSmiley = true;
 }
 return { src, isSmiley };
}

/** Linear, bounded `<img` attribute scan ignoring `data-src=` and `wp-smiley` emoji tags. */
function extractTagImages(html: string): string[] {
 if (!html) return [];
 const text = html.length > MAX_HTML_SCAN ? html.slice(0, MAX_HTML_SCAN) : html;
 const lower = text.toLowerCase();
 const urls: string[] = [];
 let pos = 0;
 for (let tags = 0; tags < MAX_IMG_TAGS; ) {
  const start = lower.indexOf('<img', pos);
  if (start === -1) break;
  const next = lower[start + 4];
  if (next && !/[\s/>]/.test(next)) { pos = start + 4; continue; }
  tags++;
  const end = text.indexOf('>', start + 4);
  if (end === -1) break;
  pos = end + 1;
  if (end - (start + 4) > MAX_TAG_CHARS) continue;
  const { src, isSmiley } = parseImgTag(text.slice(start + 4, end));
  if (src && !isSmiley) urls.push(src);
 }
 return urls;
}

/** First real image: feed media, then every `<img>` in the excerpt and body, skipping WordPress emoji glyphs. */
function firstImage(media: any[], ...html: string[]): string {
 const candidates = [...media.map(m => str(m['@_url'])), ...html.flatMap(extractTagImages)];
 for (const raw of candidates) {
  const image = safeUrl(raw);
  if (image && !publisherPlaceholder(image)) return image;
 }
 return '';
}

/**
 * Parse the WordPress feed, keeping only written breaking news. `total` counts every
 * raw item with a link and title (before filtering), so a feed that is healthy but
 * video-only filters to zero items without being reported as an outage.
 */
export function parseJayFonsecaFeed(xml: string, source: Source, seen: number): { total: number; items: Item[] } {
 const sanitized = xml.replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (entity) => {
  const decoded = he.decode(entity); return decoded === entity ? entity : [...decoded].map(c => `&#${c.codePointAt(0)};`).join('');
 });
 const doc = new XMLParser({ ignoreAttributes: false, parseTagValue: false }).parse(sanitized);
 if (!doc.rss?.channel && !doc.feed) throw new Error(`Invalid feed: ${source.id}`);
 const rows = list(doc.rss?.channel?.item ?? doc.feed?.entry);
 const dates = rows.map(r => Date.parse(str(r.pubDate ?? r.published ?? r.updated)));
 const dateCounts = new Map<number, number>();
 for (const d of dates) if (Number.isFinite(d)) dateCounts.set(d, (dateCounts.get(d) ?? 0) + 1);
 let total = 0;
 const items = new Map<string, Item>();
 rows.forEach((r, index) => {
  const link = str(typeof r.link === 'string' ? r.link : list(r.link).find(l => !l['@_rel'] || l['@_rel'] === 'alternate')?.['@_href']);
  const title = plain(str(r.title));
  if (!link || !title) return;
  total++;
  const description = str(r.description ?? r.summary), contentEncoded = str(r['content:encoded'] ?? r.content);
  const categories = list(r.category).map(str).filter(Boolean);
  const media = [...list(r['media:content']), ...list(r['media:thumbnail']), ...list(r.enclosure).filter(e => /^image\//.test(e['@_type'] ?? ''))];
  const hasAudioEnclosure = [...list(r.enclosure), ...list(r['media:content'])].some(e => /^audio\//i.test(e['@_type'] ?? '') || /^audio$/i.test(e['@_medium'] ?? ''));
  const url = normalizeJayFonsecaUrl(link);
  if (!url || items.has(url) || !isJayFonsecaBreakingNews({ url: link, title, categories, description, contentEncoded, hasAudioEnclosure })) return;
  const dek = summary(plain(description) ? description : contentEncoded);
  const date = dates[index];
  const observed = !Number.isFinite(date) || date > seen || (dateCounts.get(date) ?? 0) > 5;
  const originalLanguage = detectSpanish(title, dek);
  items.set(url, { url, source: source.id, title, summary: dek, image: firstImage(media, description, contentEncoded), time: observed ? seen : date, observed, ...classify(url, categories, title + ' ' + dek, source.id), ...(originalLanguage ? { originalLanguage } : {}) });
 });
 return { total, items: [...items.values()] };
}
