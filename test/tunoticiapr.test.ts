import * as he from 'he';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { feeds, refresh, type Env } from '../src/ingest';
import { currentItem } from '../src/current-item';
import { needsTranslation, translated, validTranslation, type Translation } from '../src/i18n';
import { canonical, publisherPlaceholder, type Item } from '../src/parse';
import { classify } from '../src/sections';
import { englishItemSQL, isEnglishSource, sources } from '../src/sources';
import { sourceMark } from '../src/brand';
import { subscribedOn } from '../src/source-compare';
import renderer from '../src/render';
import worker from '../src/index';
import {
 normalizeTuNoticiaPrUrl, parseTuNoticiaPr, parseTuNoticiaPrDate,
 tunoticiaprFeed, tunoticiaprFeeds, tunoticiaprSource, tunoticiaprSources,
} from '../src/tunoticiapr';

const html = readFileSync('test/fixtures/tunoticiapr.html', 'utf8');
const seen = Date.parse('2026-11-30T03:00:00Z'); // the capture moment, Nov 29 23:00 AST
const AST = (y: number, m: number, d: number, h: number, min = 0) => Date.UTC(y, m - 1, d, h + 4, min);

interface CardOptions { href: string; title?: string; date?: string; info?: string; images?: string[]; wrap?: boolean }
/** One homepage card in the live markup: the nota div sits inside an HTML comment. */
function card({ href, title = 'Titular de prueba', date = 'Noviembre 29,2026 / 7:43pm', info, images = ['https://www.tunoticiatv.com/videos/1/2.jpg'], wrap = true }: CardOptions): string {
 const body = `<div class="nota"><a href="${href}" rel="dofollow"><div class="imageContainer">${images.map(src => `<img src="${src}" alt="x" width="100%">`).join('')}</div><div class="fechahora">${date}</div><div class="titulo">${title}</div>${info === undefined ? '' : `<div class="info">${info}</div>`}</a></div>`;
 return `<article><div class="lazyload">${wrap ? `<!--${body}-->` : body}</div></article>`;
}
const page = (...cards: string[]) => `<html><body><h1>Noticias</h1>${cards.join('\n')}</body></html>`;
const one = (options: CardOptions) => parseTuNoticiaPr(page(card(options)), seen);

describe('registry', () => {
 it('registers one homepage endpoint and keeps XML-only fixtures away from the HTML source', () => {
  expect(tunoticiaprSource).toBe('tunoticiapr');
  expect(tunoticiaprFeed).toBe('https://www.tunoticiapr.com/');
  expect(tunoticiaprSources).toEqual([{ id: 'tunoticiapr', name: 'Tu Noticia PR', homepage: 'https://www.tunoticiapr.com', files: [] }]);
  expect(tunoticiaprFeeds).toEqual({ tunoticiapr: ['https://www.tunoticiapr.com/'] });
  expect(feeds.tunoticiapr).toEqual(['https://www.tunoticiapr.com/']);
  expect(sources.filter(s => s.id === 'tunoticiapr')).toHaveLength(1);
  expect(sources.find(s => s.id === 'tunoticiapr')!.files).toEqual([]);
  expect(isEnglishSource('tunoticiapr')).toBe(false); // Spanish default: translated to English, not the reverse
  expect(sourceMark('tunoticiapr', 'Tu Noticia PR')).toEqual({ code: 'TNPR', hue: 248 });
 });
});

describe('captured homepage fixture', () => {
 const items = parseTuNoticiaPr(html, seen);
 it('yields the 48 cards, mixing tunoticiapr.com stories and tunoticiatv.com videos', () => {
  expect(items).toHaveLength(48);
  const hosts = items.map(i => new URL(i.url).hostname);
  expect(hosts.filter(h => h === 'www.tunoticiatv.com')).toHaveLength(42);
  expect(hosts.filter(h => h === 'www.tunoticiapr.com')).toHaveLength(6);
  expect(new Set(items.map(i => i.url)).size).toBe(48);
  for (const item of items) {
   expect(item.source).toBe('tunoticiapr');
   expect(item.title).toBeTruthy();
   expect(item.title).not.toMatch(/<|&colon;|&excl;/);
   expect(item.summary).toBe('');
   expect(item.url).toMatch(/^https:\/\/www\.tunoticia(?:tv\.com\/video\/\d+|pr\.com\/[^/]+\/\d+--[^/]+)$/);
   expect(item.url.endsWith('/')).toBe(false);
   expect(item.time).toBeLessThanOrEqual(seen);
   expect(item.image).toMatch(/^https:\/\/www\.tunoticia(?:tv|pr)\.com\//);
   expect(publisherPlaceholder(item.image)).toBe(false);
  }
 });
 it('keeps the first card exactly as the publisher wrote it, with its AST time', () => {
  expect(items[0]).toMatchObject({
   url: 'https://www.tunoticiatv.com/video/362047908', title: 'Video:Asesinan a un hombre en Piñones', observed: false,
   image: 'https://www.tunoticiatv.com/videos/362047908/1892660418.jpg', section: 'policiales', time: AST(2026, 11, 29, 19, 43),
  });
 });
 it('survives unescaped double quotes inside href and decodes titles', () => {
  const mamut = items.find(i => i.url === 'https://www.tunoticiatv.com/video/2138386343')!;
  expect(mamut.title).toBe('Video: Llevan a "Mamut" directito del hospital para la Cárcel');
  const bebe = items.find(i => i.url === 'https://www.tunoticiatv.com/video/598931106')!;
  expect(bebe.title).toBe('Video:Rescatan a bebé dentro de carro en Arecibo, madre puso seguro "por error"');
  expect(items.find(i => i.url === 'https://www.tunoticiatv.com/video/1771792264')!.title).toContain('¡Ni en GTA! Se detiene');
 });
 it('replaces the lazy-load stub image with the real thumbnail and resolves relative ones', () => {
  const story = items.find(i => i.url.includes('734668097'))!;
  expect(story.image).toBe('https://www.tunoticiapr.com/noticias/734668097/tm/2133537175.png');
  expect(items.some(i => i.image.includes('img2020/img.png'))).toBe(false);
  expect(story.time).toBe(AST(2026, 11, 22, 12, 9));
 });
 it('detects Spanish per article and classifies from URL and headline', () => {
  expect(items.filter(i => i.originalLanguage === 'es').length).toBeGreaterThan(40);
  expect(items.every(i => i.originalLanguage !== 'en')).toBe(true);
  const bySection = (id: string) => items.find(i => i.url.includes(id))!.section;
  expect(bySection('/noticias-policiacas/734668097')).toBe('policiales');
  expect(bySection('/tribunales/1751865843')).toBe('policiales');
  expect(bySection('/tecnologia/1679513359')).toBe('negocios');
  expect(bySection('/video/362047908')).toBe('policiales'); // keyword: "Asesinan"
  for (const item of items) expect(currentItem(item)).toMatchObject({ section: item.section, reason: item.reason });
 });
 it('derives titles only from the card, never inventing text', () => {
  const titles = he.decode([...html.matchAll(/<div class="titulo">([\s\S]*?)<\/div>/g)].map(m => m[1]).join('\n')).replace(/\s+/g, ' ');
  for (const item of items) expect(titles).toContain(item.title);
 });
});

describe('URL normalization', () => {
 it('keeps tunoticiatv videos on /video/<id> without a trailing slash', () => {
  for (const raw of [
   'https://www.tunoticiatv.com/video/123456',
   'http://tunoticiatv.com/video/123456/',
   'https://www.tunoticiatv.com/video/123456-Video&colon;Titular?utm_source=x#frag',
  ]) expect(normalizeTuNoticiaPrUrl(raw)).toBe('https://www.tunoticiatv.com/video/123456');
  expect(normalizeTuNoticiaPrUrl('https://www.tunoticiatv.com/video/12/extra')).toBe('https://www.tunoticiatv.com/video/12');
  expect(canonical('https://www.tunoticiatv.com/video/9/', 'https://www.tunoticiatv.com')).toBe('https://www.tunoticiatv.com/video/9');
 });
 it('resolves relative tunoticiapr.com stories and normalizes host and protocol', () => {
  const expected = 'https://www.tunoticiapr.com/noticias-policiacas/734668097--A-la-c%C3%A1rcel-por-amenazar';
  expect(normalizeTuNoticiaPrUrl('noticias-policiacas/734668097--A-la-cárcel-por-amenazar')).toBe(expected);
  expect(normalizeTuNoticiaPrUrl('http://tunoticiapr.com/noticias-policiacas/734668097--A-la-c%C3%A1rcel-por-amenazar/')).toBe(expected);
  expect(normalizeTuNoticiaPrUrl('https://tunoticiapr.com/Salud/55')).toBe('https://www.tunoticiapr.com/Salud/55');
  expect(normalizeTuNoticiaPrUrl('https://tunoticiapr.com/Salud/55/')).toBe('https://www.tunoticiapr.com/Salud/55');
  expect(normalizeTuNoticiaPrUrl('https://www.tunoticiapr.com/Salud/55--x/')).toBe('https://www.tunoticiapr.com/Salud/55--x');
  expect(normalizeTuNoticiaPrUrl('Salud/55?utm_campaign=z&x=1')).toBe('https://www.tunoticiapr.com/Salud/55?x=1');
  expect(normalizeTuNoticiaPrUrl('Salud/55?a=1&not=2&amp;copy=3')).toBe('https://www.tunoticiapr.com/Salud/55?a=1&not=2&copy=3');
  expect(normalizeTuNoticiaPrUrl('noticias-policiacas/1614676140--Buscan-robo-de-más-de-$1,500-en-Sephora-')).toContain('$1,500');
 });
 it('rejects categories, promotions, /cms/, third parties, other schemes and garbage', () => {
  for (const raw of [
   '', '   ', 'noticias-policiacas', 'Gobierno-y-Politica/', 'tecnologia', 'Terms', 'anuncios/987130198', 'Anuncios/987130198',
   'cms/55', 'https://www.tunoticiapr.com/cms/55', 'https://www.tunoticiapr.com/CMS/55--x',
   'https://www.tunoticiapr.com/anuncios/987130198', 'https://www.tunoticiapr.com/Salud/abc', 'https://www.tunoticiapr.com/Salud/55x',
   'https://www.tunoticiapr.com/Salud/55/extra', 'https://www.tunoticiapr.com/Salud/55--x/extra',
   'https://www.tunoticiapr.com/', 'https://www.tunoticiapr.com/a/b/55', 'https://www.tunoticiatv.com/', 'https://www.tunoticiatv.com/video/', 'https://www.tunoticiatv.com/video/abc',
   'https://www.tunoticiatv.com/videos/1', 'https://www.tunoticiatv.com/live/55',
   'https://www.facebook.com/TuNoticiaPR/', 'https://www.tuvideopr.com/videoVN.php', 'https://evil.test/Salud/55', 'https://www.tunoticiapr.com.evil.test/Salud/55',
   'https://tunoticiapr.com@evil.test/Salud/55', 'https://user:pw@www.tunoticiapr.com/Salud/55', 'https://www.tunoticiapr.com:8443/Salud/55',
   'javascript:alert(1)', 'data:text/html,<b>1</b>', 'ftp://www.tunoticiapr.com/Salud/55', 'http://[bad',
  ]) expect(normalizeTuNoticiaPrUrl(raw), raw).toBe('');
 });
});

describe('Spanish AST dates', () => {
 it('reads all twelve months case- and accent-insensitively, with setiembre', () => {
  const names = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  names.forEach((name, index) => {
   expect(parseTuNoticiaPrDate(`${name} 15, 2026 / 10:30am`)).toBe(AST(2026, index + 1, 15, 10, 30));
   expect(parseTuNoticiaPrDate(`${name.toUpperCase()} 15,2026 / 10:30 AM`)).toBe(AST(2026, index + 1, 15, 10, 30));
  });
  expect(parseTuNoticiaPrDate('Setiembre 3, 2026 / 9:05am')).toBe(AST(2026, 9, 3, 9, 5));
  expect(parseTuNoticiaPrDate('SETIEMBRE 3,2026 / 9:05am')).toBe(AST(2026, 9, 3, 9, 5));
 });
 it('accepts the two live spellings and optional spacing', () => {
  expect(parseTuNoticiaPrDate('Noviembre 29,2026 / 7:43pm')).toBe(Date.UTC(2026, 10, 29, 23, 43));
  expect(parseTuNoticiaPrDate('Noviembre 22, 2026 / 12:09 pm')).toBe(Date.UTC(2026, 10, 22, 16, 9));
  expect(parseTuNoticiaPrDate('  Noviembre  22 , 2026 /  1:09   PM  ')).toBe(Date.UTC(2026, 10, 22, 17, 9));
  expect(parseTuNoticiaPrDate('Noviembre 22,2026/1:09pm')).toBe(Date.UTC(2026, 10, 22, 17, 9));
 });
 it('maps the 12-hour clock to AST (UTC-4) correctly at noon and midnight', () => {
  expect(parseTuNoticiaPrDate('Enero 1, 2026 / 12:00am')).toBe(Date.UTC(2026, 0, 1, 4, 0));
  expect(parseTuNoticiaPrDate('Enero 1, 2026 / 12:30am')).toBe(Date.UTC(2026, 0, 1, 4, 30));
  expect(parseTuNoticiaPrDate('Enero 1, 2026 / 1:00am')).toBe(Date.UTC(2026, 0, 1, 5, 0));
  expect(parseTuNoticiaPrDate('Enero 1, 2026 / 11:59am')).toBe(Date.UTC(2026, 0, 1, 15, 59));
  expect(parseTuNoticiaPrDate('Enero 1, 2026 / 12:00pm')).toBe(Date.UTC(2026, 0, 1, 16, 0));
  expect(parseTuNoticiaPrDate('Enero 1, 2026 / 1:00pm')).toBe(Date.UTC(2026, 0, 1, 17, 0));
  expect(parseTuNoticiaPrDate('Julio 4, 2026 / 11:59pm')).toBe(Date.UTC(2026, 6, 5, 3, 59)); // UTC date rolls; the AST date does not
  expect(parseTuNoticiaPrDate('Diciembre 31, 2026 / 8:00pm')).toBe(Date.UTC(2027, 0, 1, 0, 0));
 });
 it('is strict about the calendar and the clock', () => {
  for (const raw of [
   '', 'Noviembre', 'Noviembre 29, 2026', 'Noviembre 29,2026 / 7:43', '29 Noviembre 2026 / 7:43pm', 'Nov 29, 2026 / 7:43pm', 'Noviembre 29, 2026 / 7:43 xm',
   'Noviembre 31, 2026 / 7:43pm', 'Febrero 30, 2026 / 1:00pm', 'Febrero 29, 2026 / 1:00pm', 'Abril 31, 2026 / 1:00pm', 'Enero 0, 2026 / 1:00pm', 'Enero 32, 2026 / 1:00pm',
   'Noviembre 29, 2026 / 0:30am', 'Noviembre 29, 2026 / 13:00pm', 'Noviembre 29, 2026 / 7:60pm', 'Noviembre 29, 26 / 7:43pm', 'Foo 29, 2026 / 7:43pm', 'Noviembre 29, 2026 / 7:43pm extra',
  ]) expect(parseTuNoticiaPrDate(raw), raw).toBeNaN();
  expect(parseTuNoticiaPrDate('Febrero 29, 2028 / 1:00pm')).toBe(Date.UTC(2028, 1, 29, 17, 0)); // a real leap day
 });
 it('marks future, invalid, missing and over-repeated stamps as observed at the capture time', () => {
  const future = one({ href: 'https://www.tunoticiatv.com/video/1', date: 'Diciembre 5, 2026 / 7:43pm' })[0];
  expect(future).toMatchObject({ observed: true, time: seen });
  const invalid = one({ href: 'https://www.tunoticiatv.com/video/2', date: 'Febrero 30, 2026 / 1:00pm' })[0];
  expect(invalid).toMatchObject({ observed: true, time: seen });
  const parsed = parseTuNoticiaPr(`<article><div class="nota"><a href="https://www.tunoticiatv.com/video/3" rel="dofollow"></a><div class="titulo">Sin fecha</div></div></article>`, seen)[0];
  expect(parsed).toMatchObject({ observed: true, time: seen });
  const real = one({ href: 'https://www.tunoticiatv.com/video/4', date: 'Noviembre 29, 2026 / 7:43pm' })[0];
  expect(real).toMatchObject({ observed: false, time: AST(2026, 11, 29, 19, 43) });
  const group = (n: number) => parseTuNoticiaPr(page(...Array.from({ length: n }, (_, i) => card({ href: `https://www.tunoticiatv.com/video/${100 + i}`, title: `Titular ${i}`, date: 'Noviembre 20, 2026 / 8:00am' }))), seen);
  expect(group(5).every(i => !i.observed)).toBe(true); // five identical stamps are still believable
  expect(group(6).every(i => i.observed && i.time === seen)).toBe(true); // six are a batch stamp, not a time
 });
});

describe('card extraction', () => {
 it('isolates the anchor tag so quotes inside href never truncate the identifier', () => {
  const [a] = one({ href: 'https://www.tunoticiatv.com/video/2138386343-Video&colon;Llevana"Mamut"directitodelhospitalparalaCárcel', title: 'Llevan a "Mamut"' });
  expect(a.url).toBe('https://www.tunoticiatv.com/video/2138386343');
  const [b] = one({ href: 'https://www.tunoticiatv.com/video/598931106-Video&colon;Rescatan,madrepusoseguro"porerror""', title: 'x' });
  expect(b.url).toBe('https://www.tunoticiatv.com/video/598931106');
  const single = parseTuNoticiaPr(`<article><div class="nota"><a rel="dofollow" href='/Salud/77--Algo'><div class="titulo">Salud al día</div></a></div></article>`, seen);
  expect(single.map(i => i.url)).toEqual(['https://www.tunoticiapr.com/Salud/77--Algo']);
 });
 it('decodes entities in titles and excerpts without leaving markup', () => {
  const [item] = one({ href: 'https://www.tunoticiatv.com/video/5', title: 'Video&colon; Ni&ntilde;os &amp; adultos <b>heridos</b> &quot;hoy&quot;&excl;', info: 'Acci&oacute;n &lt;r&aacute;pida&gt; &amp; <i>efectiva</i>' });
  expect(item.title).toBe('Video: Niños & adultos heridos "hoy"!');
  expect(item.summary).toBe('Acción <rápida> & efectiva');
  expect(JSON.stringify(item)).not.toMatch(/&(?:colon|amp|ntilde|oacute|quot);|<\/?b>/);
 });
 it('uses an optional .info excerpt capped at 300 characters, otherwise an empty summary', () => {
  const long = Array.from({ length: 120 }, (_, i) => `palabra${i}`).join(' ');
  const [withInfo] = one({ href: 'https://www.tunoticiatv.com/video/6', info: long });
  expect(withInfo.summary.length).toBeLessThanOrEqual(300);
  expect(withInfo.summary.endsWith('…')).toBe(true);
  expect(withInfo.summary.startsWith('palabra0 palabra1')).toBe(true);
  const [short] = one({ href: 'https://www.tunoticiatv.com/video/7', info: 'Un resumen breve.' });
  expect(short.summary).toBe('Un resumen breve.');
  expect(one({ href: 'https://www.tunoticiatv.com/video/8' })[0].summary).toBe('');
  expect(one({ href: 'https://www.tunoticiatv.com/video/9', info: '   ' })[0].summary).toBe('');
 });
 it('skips the publisher placeholders and takes the first real image, or none', () => {
  const real = 'https://www.tunoticiatv.com/videos/10/1.jpg';
  for (const stub of ['img2020/img.png', 'https://www.tunoticiapr.com/img2020/img.png', 'img/notm.png', 'https://tunoticiapr.com/img/notm.png', 'img2020/logo_tunoticiapr.png'])
   expect(one({ href: 'https://www.tunoticiatv.com/video/10', images: [stub, real] })[0].image, stub).toBe(real);
  expect(one({ href: 'https://www.tunoticiatv.com/video/11', images: ['img2020/img.png', 'img/notm.png'] })[0].image).toBe('');
  expect(one({ href: 'https://www.tunoticiatv.com/video/12', images: [] })[0].image).toBe('');
  expect(one({ href: 'https://www.tunoticiatv.com/video/13', images: ['noticias/13/tm/1.png'] })[0].image).toBe('https://www.tunoticiapr.com/noticias/13/tm/1.png');
  expect(one({ href: 'https://www.tunoticiatv.com/video/14', images: ['javascript:alert(1)', real] })[0].image).toBe(real);
  const dataSrcOnly = `<article><div class="nota"><a href="https://www.tunoticiatv.com/video/15" rel="dofollow"><img data-src="${real}" alt="x"><div class="titulo">Solo data-src</div></a></div></article>`;
  expect(parseTuNoticiaPr(dataSrcOnly, seen)[0].image).toBe('');
  expect(publisherPlaceholder('https://www.tunoticiapr.com/img2020/img.png')).toBe(true);
  expect(publisherPlaceholder('https://tunoticiapr.com/img/notm.png')).toBe(true);
  expect(publisherPlaceholder('https://www.tunoticiapr.com/img2020/logo_tunoticiapr.png')).toBe(true);
  expect(publisherPlaceholder('https://www.tunoticiapr.com/noticias/1/tm/2.png')).toBe(false);
 });
 it('supports multi-class wrappers and deduplicates same story id across slugs or section case', () => {
  const multi = `<article><div class="nota destacada"><a href="noticias-policiacas/55--slug-a" rel="dofollow"><div class="titulo grande">Titular original</div></a></div></article>`;
  const dupSlug = `<article><div class="nota"><a href="Noticias-Policiacas/55--slug-editado" rel="dofollow"><div class="titulo">Titular editado</div></a></div></article>`;
  const items = parseTuNoticiaPr(page(
   multi,
   dupSlug,
   card({ href: 'https://www.tunoticiatv.com/video/20', title: 'Primero', wrap: false }),
   card({ href: 'http://tunoticiatv.com/video/20/', title: 'Duplicado' }),
   card({ href: 'Salud/30--x', title: 'Otro' }),
  ), seen);
  expect(items.map(i => [i.url, i.title])).toEqual([
   ['https://www.tunoticiapr.com/noticias-policiacas/55--slug-a', 'Titular original'],
   ['https://www.tunoticiatv.com/video/20', 'Primero'],
   ['https://www.tunoticiapr.com/Salud/30--x', 'Otro'],
  ]);
 });
 it('drops promotions, categories and third-party cards without failing the page', () => {
  const items = parseTuNoticiaPr(page(
   card({ href: 'anuncios/987130198', title: '¡El APP de TU Noticia PR ya está disponible!' }),
   card({ href: 'noticias-policiacas', title: 'Categoría' }),
   card({ href: 'https://www.facebook.com/TuNoticiaPR/', title: 'Facebook' }),
   card({ href: 'https://www.tunoticiatv.com/video/21', title: 'Válido' }),
  ), seen);
  expect(items.map(i => i.title)).toEqual(['Válido']);
 });
 it('returns nothing for pages and cards it cannot trust, so the scan fails loudly', () => {
  expect(parseTuNoticiaPr('', seen)).toEqual([]);
  expect(parseTuNoticiaPr('<html><body><h1>Noticias</h1></body></html>', seen)).toEqual([]);
  expect(parseTuNoticiaPr('{"error":"nope"}', seen)).toEqual([]);
  expect(parseTuNoticiaPr(page(card({ href: '', title: 'Sin enlace' })), seen)).toEqual([]);
  expect(parseTuNoticiaPr(page(card({ href: 'https://www.tunoticiatv.com/video/22', title: '' })), seen)).toEqual([]);
  expect(parseTuNoticiaPr('<article><div class="nota"><a href="https://www.tunoticiatv.com/video/23"><div class="titulo">Sin cierre', seen)).toEqual([]);
  expect(parseTuNoticiaPr('<article><div class="lazyload"><p>nada</p></div></article>', seen)).toEqual([]);
  expect(parseTuNoticiaPr(`<article><div class="nota"><a href="https://www.tunoticiatv.com/video/24"`, seen)).toEqual([]);
  expect(parseTuNoticiaPr(`<ARTICLE><div class="nota"><a href="https://www.tunoticiatv.com/video/25" rel="dofollow"><div class="titulo">Mayúsculas</div></a></div></ARTICLE>`, seen)).toHaveLength(1);
 });
 it('stays linear on hostile or oversized input', () => {
  const started = Date.now();
  parseTuNoticiaPr('<article>'.repeat(80000), seen);
  parseTuNoticiaPr('<article><div class="nota"><a' + ' href=""x'.repeat(20000) + '><div class="titulo">x</div></a></div></article>', seen);
  parseTuNoticiaPr('<article>' + '<div'.repeat(80000) + '</article>', seen);
  parseTuNoticiaPr('<article>' + '<img'.repeat(80000) + '</article>', seen);
  parseTuNoticiaPr('<article>'.repeat(5000) + '<!--'.repeat(5000), seen);
  const many = Array.from({ length: 250 }, (_, i) => card({ href: `https://www.tunoticiatv.com/video/${2000 + i}`, title: `T ${i}`, date: 'Noviembre 20, 2026 / 8:00am' }));
  expect(parseTuNoticiaPr(page(...many), seen)).toHaveLength(200);
  expect(parseTuNoticiaPr('<article>' + 'x'.repeat(1_000_005) + '</article>', seen)).toEqual([]);
  expect(Date.now() - started).toBeLessThan(1000);
 });
});

describe('section classification', () => {
 const cases: [string, string, string][] = [
  ['noticias-policiacas/1--x', 'Titular neutro', 'policiales'],
  ['tribunales/1--x', 'Titular neutro', 'policiales'],
  ['Gobierno-y-Politica/1--x', 'Titular neutro', 'politica'],
  ['noticias-internacionales/1--x', 'Titular neutro', 'mundo'],
  ['Finanzas/1--x', 'Titular neutro', 'negocios'],
  ['tecnologia/1--x', 'Titular neutro', 'negocios'],
  ['el-tiempo/1--x', 'Titular neutro', 'clima'],
  ['Deportes/1--x', 'Titular neutro', 'deportes'],
  ['Salud/1--x', 'Titular neutro', 'salud'],
 ];
 for (const [href, title, section] of cases) it(`maps /${href.split('/')[0]}/ to ${section} at ingest and at render`, () => {
  const [item] = one({ href, title });
  expect(item).toMatchObject({ section, reason: 'url' });
  expect(currentItem(item)).toMatchObject({ section, reason: 'url' });
  expect(classify(item.url, [], item.title, 'tunoticiapr')).toMatchObject({ section });
 });
 it('falls back to headline keywords for videos and bare sections', () => {
  const [video] = one({ href: 'https://www.tunoticiatv.com/video/40', title: 'Video:Gongo realiza arresto tras hurto en Bayamón' });
  expect(video).toMatchObject({ section: 'policiales', reason: 'keywords' });
  expect(currentItem(video)).toMatchObject({ section: 'policiales', reason: 'keywords' });
  const [local] = one({ href: 'noticias-locales/41--x', title: 'Titular sin pistas' });
  expect(local).toMatchObject({ section: 'otras', reason: 'fallback' });
  const [sport] = one({ href: 'https://www.tunoticiatv.com/video/42', title: 'Video: Cangrejeros ganan en el baloncesto superior' });
  expect(sport.section).toBe('deportes');
 });
 it('maps /el-tiempo/ across outlets and does not alter unrelated path substrings', () => {
  expect(classify('https://www.elnuevodia.com/noticias/tribunales/x/', [], 'x').section).toBe('policiales');
  expect(classify('https://www.elnuevodia.com/el-tiempo/lluvia-hoy/', [], 'Lluvia').section).toBe('clima');
  expect(classify('https://example.com/internacionales/x/', [], 'Titular').section).toBe('otras');
  expect(classify('https://example.com/finanzasdelhogar/x/', [], 'Titular').section).toBe('otras');
 });
});

describe('rendered pages', () => {
 it('labels the source on /fuentes as a public HTML homepage, not RSS', async () => {
  const es = await renderer.fetch(new Request('https://news.dev.pr/fuentes'), { items: [], translations: {}, feeds: [] }).text();
  const en = await renderer.fetch(new Request('https://news.dev.pr/fuentes?lang=en'), { items: [], translations: {}, feeds: [] }).text();
  const row = (page: string) => {
   const start = page.indexOf('Tu Noticia PR');
   const end = page.indexOf('</span></div>', start);
   return page.slice(start, end === -1 ? page.length : end);
  };
  expect(es).toContain('Tu Noticia PR');
  expect(row(es)).toContain('Español · Portada pública (HTML)');
  expect(row(en)).toContain('Spanish · Public homepage (HTML)');
  expect(row(es)).not.toContain('· RSS');
  expect(es).toContain('<a href="https://www.tunoticiapr.com" target="_blank"');
 });
 it('registers the outlet on /comparar with its AST registration day and a bilingual coverage note', async () => {
  expect(subscribedOn.tunoticiapr).toBe('2026-11-29');
  const live = { items: [], translations: {}, feeds: [{ source: 'tunoticiapr', last_ok: Date.now(), error: null }] as never, sourceClicks: null };
  const es = await renderer.fetch(new Request('https://news.dev.pr/comparar'), live).text();
  const en = await renderer.fetch(new Request('https://news.dev.pr/comparar?lang=en'), live).text();
  expect(es).toContain('data-source="tunoticiapr"');
  expect(es).toContain('Portada pública en HTML (incluidos sus videos en tunoticiatv.com), registrada el 29 de noviembre de 2026. No ofrece un RSS de noticias utilizable. Un día anterior sin artículo capturado es un guion.');
  expect(en).toContain('Public homepage HTML (including its videos on tunoticiatv.com), registered on November 29, 2026. The site offers no usable news RSS. A day before that with no captured article is a dash.');
 });
 it('serves its stories in the Spanish edition and names the source', async () => {
  const items = parseTuNoticiaPr(html, seen);
  const response = await renderer.fetch(new Request('https://news.dev.pr/s/policiales'), { items, translations: {}, feeds: [] });
  const body = await response.text();
  expect(response.status).toBe(200);
  expect(body).toContain('Tu Noticia PR');
  expect(body).toContain('Asesinan a un hombre en Piñones');
 });
 it('uses a fresh HTML cache namespace', () => {
  expect(readFileSync('src/index.ts', 'utf8')).toContain("caches.open('prnews-html-v51')");
 });
});

function database(): D1Database {
 const sqlite = new DatabaseSync(':memory:');
 sqlite.exec(readFileSync('migrations/0001_live.sql', 'utf8'));
 sqlite.exec(readFileSync('migrations/0004_digest.sql', 'utf8'));
 sqlite.exec(readFileSync('migrations/0010_image_enrich.sql', 'utf8'));
 sqlite.exec('CREATE TABLE IF NOT EXISTS story_ids (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL UNIQUE)');
 function prepare(sql: string): any {
  let args: any[] = [];
  return { bind(...values: any[]) { args = values; return this; }, async first() { return sqlite.prepare(sql).get(...args) ?? null; }, async all() { return { results: sqlite.prepare(sql).all(...args) }; }, async run() { const result = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; } };
 }
 return { prepare, async batch(statements: any[]) { return Promise.all(statements.map(s => s.run())); } } as unknown as D1Database;
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('live ingestion', () => {
 const now = Date.parse('2026-11-30T03:00:00Z');
 const fresh = parseTuNoticiaPr(html, now).filter(i => i.time >= now - 14 * 86400000);
 it('stores the cards, answers 304 without reparsing, and queues Spanish rows for English translation', async () => {
  const DB = database();
  const translateInputs: { id: number; title: string; summary: string }[][] = [];
  const AI = { run: vi.fn(async (_model: string, input: { messages: { role: string; content: string }[] }) => {
   const rows = JSON.parse(input.messages[1].content) as { id: number; title: string; summary: string }[];
   translateInputs.push(rows);
   return { response: JSON.stringify({ articles: rows.map(r => ({ id: r.id, title: `English: ${r.title}`, summary: '' })) }) };
  }) };
  const env = { DB, AI } as unknown as Env;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const requests: { url: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: URL, options?: { headers?: Record<string, string> }) => {
   const url = input.toString();
   requests.push({ url, headers: options?.headers ?? {} });
   return url === tunoticiaprFeed ? new Response(html, { headers: { etag: '"tn1"', 'content-type': 'text/html; charset=UTF-8' } }) : new Response('', { status: 500 });
  }));
  await refresh(env);
  const feedCalls = requests.filter(r => r.url === tunoticiaprFeed);
  expect(feedCalls).toHaveLength(1);
  expect(feedCalls[0].headers['User-Agent']).toBe('news.dev.pr/1.0 (+https://news.dev.pr/about)');
  const state = await DB.prepare("SELECT status,error,failures,item_count,etag FROM feed_state WHERE source='tunoticiapr'").first<any>();
  expect(state).toMatchObject({ status: 200, error: null, failures: 0, item_count: 48, etag: '"tn1"' });
  const rows = (await DB.prepare("SELECT url,payload,translation FROM articles WHERE source='tunoticiapr'").all<{ url: string; payload: string; translation: string | null }>()).results;
  expect(rows).toHaveLength(fresh.length); // only the last 14 days are stored, as for every source
  expect(fresh.length).toBe(15); // 33 of the 48 captured cards predate the 14-day window
  for (const row of rows) {
   const item = JSON.parse(row.payload) as Item;
   expect(item.url).toBe(row.url);
   expect(item.source).toBe('tunoticiapr');
   expect(item.summary).toBe('');
  }
  // Spanish→English queue: empty-summary rows are claimed and validate with an empty English summary.
  expect(translateInputs.flat().length).toBe(Math.min(96, fresh.length));
  expect(translateInputs.flat().every(r => r.summary === '')).toBe(true);
  const translatedRows = rows.filter(r => r.translation);
  expect(translatedRows).toHaveLength(fresh.length);
  const sample = rows[0];
  const item = JSON.parse(sample.payload) as Item, entry = JSON.parse(sample.translation!) as Translation;
  expect(entry).toMatchObject({ originalTitle: item.title, originalSummary: '', summary: '' });
  expect(entry.title).toBe(`English: ${item.title}`);
  expect(validTranslation(item, entry)).toBe(true);
  expect(needsTranslation(item, {})).toBe(true);
  expect(needsTranslation(item, { [item.url]: entry })).toBe(false);
  expect(translated(item, 'en', { [item.url]: entry })).toMatchObject({ translated: true, title: entry.title, summary: '' });
  expect(translated(item, 'es', { [item.url]: entry })).toMatchObject({ translated: false, title: item.title });
  const reverse = await DB.prepare(`SELECT COUNT(*) AS n FROM articles WHERE source='tunoticiapr' AND ${englishItemSQL}`).first<any>();
  expect(reverse.n).toBe(0); // never claimed by the English→Spanish queue
  // Conditional request: the stored validator is sent and a 304 keeps every row and translation.
  const before = (await DB.prepare("SELECT url,payload,translation FROM articles WHERE source='tunoticiapr' ORDER BY url").all()).results;
  vi.spyOn(Date, 'now').mockReturnValue(now + 900001);
  const conditional = vi.fn(async () => new Response(null, { status: 304 }));
  vi.stubGlobal('fetch', conditional);
  await refresh(env);
  const calls = (conditional.mock.calls as unknown as [URL, { headers: Record<string, string> }?][]).filter(([url]) => String(url) === tunoticiaprFeed);
  expect(calls).toHaveLength(1);
  expect(calls[0][1]!.headers['If-None-Match']).toBe('"tn1"');
  const after = (await DB.prepare("SELECT url,payload,translation FROM articles WHERE source='tunoticiapr' ORDER BY url").all()).results;
  expect(after).toEqual(before);
  expect((await DB.prepare("SELECT status,item_count FROM feed_state WHERE source='tunoticiapr'").first<any>())).toMatchObject({ status: 304, item_count: 48 });
  // The public page renders the stored stories in both editions.
  const home = await worker.fetch(new Request('https://example.com/?lang=en'), env);
  expect(home.status).toBe(200);
 });
 it('accepts an LLM reply that omits the summary key when the item summary is empty', async () => {
  const DB = database();
  const AI = { run: vi.fn(async (_model: string, input: { messages: { role: string; content: string }[] }) => {
   const rows = JSON.parse(input.messages[1].content) as { id: number; title: string }[];
   return { response: JSON.stringify({ articles: rows.map(r => ({ id: r.id, title: `English: ${r.title}` })) }) };
  }) };
  const env = { DB, AI } as unknown as Env;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubGlobal('fetch', vi.fn(async (input: URL) => String(input) === tunoticiaprFeed ? new Response(page(card({ href: 'https://www.tunoticiatv.com/video/999', title: 'Video: Noticia sin resumen' }))) : new Response('', { status: 500 })));
  await refresh(env);
  const row = await DB.prepare("SELECT payload,translation FROM articles WHERE source='tunoticiapr' LIMIT 1").first<{ payload: string; translation: string | null }>();
  expect(row?.translation).toBeTruthy();
  expect(validTranslation(JSON.parse(row!.payload) as Item, JSON.parse(row!.translation!) as Translation)).toBe(true);
 });
 it('records a failure instead of storing anything when the page has no usable cards', async () => {
  const DB = database(), env = { DB } as Env;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubGlobal('fetch', vi.fn(async (input: URL) => String(input) === tunoticiaprFeed ? new Response('<html><body><h1>Mantenimiento</h1></body></html>') : new Response('', { status: 500 })));
  await refresh(env);
  const state = await DB.prepare("SELECT failures,error FROM feed_state WHERE source='tunoticiapr'").first<any>();
  expect(state).toMatchObject({ failures: 1, error: 'Feed contained no usable articles' });
  expect((await DB.prepare("SELECT COUNT(*) AS n FROM articles WHERE source='tunoticiapr'").first<any>()).n).toBe(0);
 });
});
