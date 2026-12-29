import { canonical, plain, safeUrl, summary, type Item } from './parse';
import { classify } from './sections';

// Only dated homepage cards. Section links and thumbnail anchors are not headlines.
export function parseSinComillas(html: string, seen: number): Item[] {
 if (html.length > 1_000_000) return [];
 const items = new Map<string, Item>();
 for (const block of html.split(/<article\b/i, 201).slice(1)) {
  const end = block.indexOf('</article>');
  if (end < 0 || end > 16384) continue;
  const card = block.slice(0, end);
  const heading = /<h[1-6]\b[^>]*>\s*<a\b[^>]*\shref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(card);
  if (!heading) continue;
  const title = plain(heading[2]);
  const url = canonical(heading[1], 'https://sincomillas.com/');
  if (!title || !/^https:\/\/sincomillas\.com\/[^/?#]+\/$/.test(url) || items.has(url)) continue;
  const time = Date.parse(/<time\b[^>]*\sdatetime="([^"]+)"/i.exec(card)?.[1] ?? '');
  if (!Number.isFinite(time) || time > seen) continue;
  const dek = summary(/<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(card)?.[1] ?? '');
  const thumbnail = safeUrl(/<img\b[^>]*\ssrc="([^"]+)"/i.exec(card)?.[1] ?? '');
  const image = /^https:\/\/i\d+\.wp\.com\/sincomillas\.com\/wp-content\/uploads\//.test(thumbnail) ? thumbnail : '';
  items.set(url, { url, source: 'sincomillas', title, summary: dek, image, time, observed: false,
   ...classify(url, [], title + ' ' + dek) });
 }
 return [...items.values()];
}
