import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isJayFonsecaBreakingNews, jayfonsecaFeed, jayfonsecaFeeds, jayfonsecaSource, jayfonsecaSources, normalizeJayFonsecaUrl, parseJayFonsecaFeed, type JayFonsecaCandidate } from '../src/jayfonseca';
import { sources, isEnglishSource, englishSourceIds } from '../src/sources';
import { feeds, refresh } from '../src/ingest';
import { sourceMark } from '../src/brand';
import { canonical, publisherPlaceholder } from '../src/parse';
import { buildComparison, renderComparison, subscribedOn } from '../src/source-compare';
import renderer from '../src/render';

// Fixtures captured over real HTTP on 2026-11-29 (docs/jayfonseca-source.md). The main feed
// capture is a weekend batch of ten YouTube video posts; the Luma tag feed is the same
// WordPress feed generator and carries ten written breaking-news posts.
const source = jayfonsecaSources[0];
const seen = Date.parse('2026-11-29T23:00:00Z');
const read = (name: string) => readFileSync(`test/fixtures/${name}`, 'utf8');
const videoXml = read('jayfonseca_feed.xml');
const writtenXml = read('jayfonseca_written.xml');
const PROSE = 'La Legislatura aprobó anoche el proyecto después de un debate de varias horas en el que se discutieron los cambios al presupuesto y sus efectos sobre los municipios de toda la isla. '.repeat(2);
const candidate = (over: Partial<JayFonsecaCandidate> = {}): JayFonsecaCandidate => ({
 url: 'https://api.jayfonseca.com/proyecto-aprobado/', title: 'Proyecto aprobado', categories: ['Noticias con Calle'],
 description: 'La Legislatura aprobó anoche el proyecto del presupuesto.', contentEncoded: `<p>${PROSE}</p>`, ...over,
});
const item = (body: string, extra = '') => `<item><title>Titular de prueba</title><link>https://api.jayfonseca.com/titular-de-prueba/</link><pubDate>Sun, 29 Nov 2026 12:00:00 +0000</pubDate>${extra}${body}</item>`;
const rss = (...items: string[]) => `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Jay Fonseca</title>${items.join('')}</channel></rss>`;

describe('Jay Fonseca registry', () => {
 it('registers one Spanish source with a single public feed and no XML snapshot file', () => {
  expect(jayfonsecaSource).toBe('jayfonseca');
  expect(jayfonsecaFeed).toBe('https://api.jayfonseca.com/feed/');
  expect(jayfonsecaSources).toEqual([{ id: 'jayfonseca', name: 'Jay Fonseca', homepage: 'https://jayfonseca.com', files: [] }]);
  expect(jayfonsecaFeeds).toEqual({ jayfonseca: ['https://api.jayfonseca.com/feed/'] });
  expect(sources.find(s => s.id === 'jayfonseca')).toBe(jayfonsecaSources[0]);
  expect(feeds.jayfonseca).toEqual(['https://api.jayfonseca.com/feed/']); // no query string: robots.txt disallows /*?
  expect(feeds.jayfonseca[0]).not.toContain('?');
  expect(isEnglishSource('jayfonseca')).toBe(false);
  expect(englishSourceIds as readonly string[]).not.toContain('jayfonseca');
  expect(sourceMark('jayfonseca', 'Jay Fonseca')).toEqual({ code: 'JF', hue: 342 });
 });
});

describe('Jay Fonseca URL normalization', () => {
 it('rewrites the headless API host to the public slash-free article URL', () => {
  const expected = 'https://jayfonseca.com/pedro-sanchez-admite-derrota';
  for (const raw of ['https://api.jayfonseca.com/pedro-sanchez-admite-derrota/', 'https://jayfonseca.com/pedro-sanchez-admite-derrota/', 'https://www.jayfonseca.com/pedro-sanchez-admite-derrota', 'http://api.jayfonseca.com/pedro-sanchez-admite-derrota//', 'https://API.JayFonseca.com/pedro-sanchez-admite-derrota/?utm_source=x&fbclid=y#top', ' https://api.jayfonseca.com/pedro-sanchez-admite-derrota/ ']) expect(normalizeJayFonsecaUrl(raw)).toBe(expected);
  expect(canonical('https://jayfonseca.com/slug/', 'https://jayfonseca.com')).toBe('https://jayfonseca.com/slug');
  expect(canonical('https://www.jayfonseca.com/slug/', 'https://jayfonseca.com')).toBe('https://www.jayfonseca.com/slug');
  expect(canonical('https://example.com/slug', 'https://jayfonseca.com')).toBe('https://example.com/slug/'); // other hosts keep the shared trailing slash
 });
 it('rejects third-party hosts, credentials, ports, other schemes, roots and show or taxonomy sections', () => {
  const rejected = ['https://evil.test/slug/', 'https://jayfonseca.com.evil.test/slug/', 'https://notjayfonseca.com/slug/', 'https://user:pw@api.jayfonseca.com/slug/', 'https://api.jayfonseca.com:8443/slug/', 'ftp://api.jayfonseca.com/slug/', 'javascript:alert(1)', 'not a url', '',
   'https://api.jayfonseca.com/', 'https://jayfonseca.com', 'https://jayfonseca.com/?p=100393',
   'https://api.jayfonseca.com/podcast-las-noticias-con-calle-23-de-noviembre-de-2026/',
   ...['briefing/x', 'podcast/x', 'podcasts/x', 'categoria/x', 'category/x', 'author/x', 'tag/luma', 'tema/x', 'tienda', 'tienda/producto', 'habla-con-jay', 'suscribirse'].map(p => `https://api.jayfonseca.com/${p}/`)];
  for (const raw of rejected) expect(normalizeJayFonsecaUrl(raw), raw).toBe('');
  expect(normalizeJayFonsecaUrl('https://api.jayfonseca.com/tienda-de-luz-sube/')).toBe('https://jayfonseca.com/tienda-de-luz-sube'); // a slug that merely starts with a blocked word is an article
  expect(normalizeJayFonsecaUrl('https://api.jayfonseca.com/podcast-genera-debate/')).toBe('https://jayfonseca.com/podcast-genera-debate');
  expect(normalizeJayFonsecaUrl('https://api.jayfonseca.com/nota/?a=1&not=2&amp;copy=3')).toBe('https://jayfonseca.com/nota?a=1&not=2&copy=3');
 });
});

describe('Jay Fonseca breaking-news filter', () => {
 it('keeps a written post, including one in the Noticias con Calle category', () => {
  expect(isJayFonsecaBreakingNews(candidate())).toBe(true);
  expect(isJayFonsecaBreakingNews(candidate({ categories: [] }))).toBe(true);
  expect(isJayFonsecaBreakingNews(candidate({ description: '', contentEncoded: `<p>${PROSE}</p>` }))).toBe(true); // prose alone is enough
  expect(isJayFonsecaBreakingNews(candidate({ description: 'Resumen de más de veinte caracteres.', contentEncoded: '' }))).toBe(true);
 });
 it('rejects bad URLs, audio enclosures and posts with no written prose', () => {
  expect(isJayFonsecaBreakingNews(candidate({ url: 'https://evil.test/x/' }))).toBe(false);
  expect(isJayFonsecaBreakingNews(candidate({ url: 'https://api.jayfonseca.com/podcasts/episodio/' }))).toBe(false);
  expect(isJayFonsecaBreakingNews(candidate({ hasAudioEnclosure: true }))).toBe(false);
  expect(isJayFonsecaBreakingNews(candidate({ hasAudioEnclosure: false }))).toBe(true);
  expect(isJayFonsecaBreakingNews(candidate({ description: '', contentEncoded: '' }))).toBe(false);
  expect(isJayFonsecaBreakingNews(candidate({ description: 'Corto.', contentEncoded: '<p>Poco texto.</p>' }))).toBe(false);
 });
 it('rejects podcast and show categories after accent folding, but not Noticias con Calle itself', () => {
  for (const category of ['Podcasts', 'PODCAST', 'Recursos Humanos con Calle', 'Economía con Calle', 'Abogados con Calle', 'Mascotas con Calle', 'Empresarismo con Calle', 'Cannabis 101', 'Cátedra Extendida', 'La Dieta Empieza el Lunes', 'El Arte de la Guerra', 'El Nuevo Orden Mundial']) {
   expect(isJayFonsecaBreakingNews(candidate({ categories: ['Noticias con Calle', category] })), category).toBe(false);
  }
  expect(isJayFonsecaBreakingNews(candidate({ categories: ['Noticias con Calle', 'Luma', 'Energía'] }))).toBe(true);
 });
 it('rejects the daily roundup and podcast show titles', () => {
  for (const title of ['Noticias con Calle de hoy', 'Noticias con Calle del lunes', 'Las Noticias con Calle de viernes', 'Vea aquí el resumen de Noticias con Calle de este lunes', 'Vea aquí el resumen de las Noticias con Calle de la semana']) {
   expect(isJayFonsecaBreakingNews(candidate({ title })), title).toBe(false);
  }
  expect(isJayFonsecaBreakingNews(candidate({ title: 'Las Noticias con Calle sobre Luma no son de hoy' }))).toBe(true);
 });
 it('rejects podcast and audio embeds', () => {
  for (const markup of ['<iframe src="https://open.spotify.com/embed/episode/1"></iframe>', '<a href="https://podcasts.apple.com/us/podcast/x">ep</a>', '<a href="https://anchor.fm/x">ep</a>', '<a href="https://www.buzzsprout.com/1">ep</a>', '<a href="https://megaphone.fm/x">ep</a>', '<a href="https://simplecast.com/x">ep</a>', '<figure class="wp-block-embed-spotify"></figure>', '<figure class="wp-block-audio"></figure>', '<audio controls src="a.mp3"></audio>']) {
   expect(isJayFonsecaBreakingNews(candidate({ contentEncoded: `${markup}<p>${PROSE}</p>` })), markup).toBe(false);
  }
 });
 it('rejects video embeds with short prose or no excerpt, but keeps a written article that embeds a video', () => {
  const embeds = ['<figure class="wp-block-embed-youtube"></figure>', '<figure class="is-provider-youtube"></figure>', '<iframe src="https://www.youtube.com/embed/abc"></iframe>', '<iframe src="https://www.youtube-nocookie.com/embed/abc"></iframe>', '<a href="https://youtu.be/abc">v</a>', '<iframe src="https://www.facebook.com/plugins/video.php?href=x"></iframe>', '<figure class="wp-block-embed-facebook"></figure>', '<iframe src="https://www.tiktok.com/embed/1"></iframe>', '<iframe src="https://player.vimeo.com/video/1"></iframe>'];
  for (const embed of embeds) {
   expect(isJayFonsecaBreakingNews(candidate({ description: '', contentEncoded: embed })), embed).toBe(false);
   expect(isJayFonsecaBreakingNews(candidate({ contentEncoded: `${embed}<p>Un texto corto sobre el video del día de hoy.</p>` })), embed).toBe(false); // excerpt present, prose under 250
   expect(isJayFonsecaBreakingNews(candidate({ description: '', contentEncoded: `${embed}<p>${PROSE}</p>` })), embed).toBe(false); // long prose but no excerpt
   expect(isJayFonsecaBreakingNews(candidate({ contentEncoded: `${embed}<p>${PROSE}</p>` })), embed).toBe(true);
  }
 });
 it('rejects channel, membership, merch and episode promotions, in the title or the body', () => {
  const promos = ['Únete a la Cátedra y recibe más', 'Suscríbete a nuestro canal hoy', 'Inscríbete a Patreon ya', 'Canal Premium de Jay Fonseca', 'Eres miembro del canal premium', 'youtube/catedraextendida', 'Los datos con Jay Fonseca', 'Rifaremos 2 boletos para el concierto', 'Sorteo de merch oficial', 'Nuevo episodio disponible', 'Escucha el podcast completo', 'Escucha nuestro podcast', 'Disponible en Spotify y Apple Podcasts'];
  for (const promo of promos) {
   expect(isJayFonsecaBreakingNews(candidate({ title: promo })), `title ${promo}`).toBe(false);
   expect(isJayFonsecaBreakingNews(candidate({ contentEncoded: `<p>${PROSE}</p><p>${promo}</p>` })), `body ${promo}`).toBe(false);
   expect(isJayFonsecaBreakingNews(candidate({ description: `${promo}. Más detalles en la nota completa.` })), `excerpt ${promo}`).toBe(false);
  }
 });
 it('keeps genuine news that merely mentions YouTube, podcasts or Spotify in prose', () => {
  const body = `<p>${PROSE}</p><p>La Cámara transmitió la vista por su canal de YouTube y el senador habló en un podcast sobre el tema. La plataforma Spotify no fue parte del caso.</p>`;
  expect(isJayFonsecaBreakingNews(candidate({ title: 'Senador habló en un podcast y en YouTube sobre el presupuesto', contentEncoded: body }))).toBe(true);
 });
});

describe('Jay Fonseca real fixtures', () => {
 it('filters the weekend video-only batch cleanly to zero items without an error', () => {
  const result = parseJayFonsecaFeed(videoXml, source, seen);
  expect(result).toEqual({ total: 10, items: [] });
  expect(videoXml.match(/<item>/g)).toHaveLength(10);
  expect(videoXml.match(/wp-block-embed-youtube/g)).toHaveLength(10);
  expect(read('jayfonseca_feed.xml.headers')).toMatch(/^HTTP\/2 200/);
 });
 it('parses the ten written breaking-news posts of the Luma tag feed', () => {
  const { total, items } = parseJayFonsecaFeed(writtenXml, source, seen);
  expect(total).toBe(10);
  expect(items).toHaveLength(10);
  expect(read('jayfonseca_written.xml.headers')).toMatch(/^HTTP\/2 200/);
  for (const row of items) {
   expect(row.source).toBe('jayfonseca');
   expect(row.url).toMatch(/^https:\/\/jayfonseca\.com\/[a-z0-9-]+$/);
   expect(row.url).not.toContain('api.');
   expect(row.title).toBeTruthy();
   expect(row.title).not.toMatch(/&#?\w+;/);
   expect(row.summary.length).toBeGreaterThan(20);
   expect(row.summary.length).toBeLessThanOrEqual(300);
   expect(row.summary).not.toMatch(/<\/?\w|&#?\w+;/);
   expect(row.image).toMatch(/^https:\/\/api\.jayfonseca\.com\/wp-content\/uploads\//);
   expect(row.observed).toBe(false);
   expect(row.time).toBeLessThanOrEqual(seen);
  }
  const [first] = items;
  expect(first.url).toBe('https://jayfonseca.com/con-caso-de-luma-en-sus-manos-y-en-la-suite-de-fortaleza');
  expect(first.title).toBe('Con caso de Luma en sus manos, y en la suite de Fortaleza');
  expect(first.time).toBe(Date.parse('Mon, 23 Nov 2026 16:46:10 +0000'));
  expect(first.image).toBe('https://api.jayfonseca.com/wp-content/uploads/2026/11/1_LUMA.jpg'); // the gallery photo, not an emoji glyph
  expect(items.find(row => row.title.includes('“sabe”'))).toBeTruthy(); // numeric entities decoded
  expect(items.filter(row => row.originalLanguage === 'es').length).toBeGreaterThanOrEqual(6);
  expect(items.filter(row => row.section === 'energia').length).toBeGreaterThanOrEqual(5); // classification reaches the new urls
  expect(new Set(items.map(row => row.url)).size).toBe(10);
 });
 it('marks future or crowded dates as observed and deduplicates the canonical URL', () => {
  const early = parseJayFonsecaFeed(writtenXml, source, Date.parse('2026-09-01T00:00:00Z'));
  expect(early.items.every(row => row.observed && row.time === Date.parse('2026-09-01T00:00:00Z'))).toBe(true);
  const dup = parseJayFonsecaFeed(rss(item('<description>Una descripción más larga que veinte caracteres.</description>'), item('<description>Otra descripción larga con suficiente texto.</description>').replace('/titular-de-prueba/', '/titular-de-prueba')), source, seen);
  expect(dup.total).toBe(2);
  expect(dup.items).toHaveLength(1);
  expect(dup.items[0].url).toBe('https://jayfonseca.com/titular-de-prueba');
 });
 it('drops audio enclosures, podcast items and offsite links while counting them in the raw total', () => {
  const body = '<description>Una descripción más larga que veinte caracteres.</description>';
  const result = parseJayFonsecaFeed(rss(
   item(body, '<enclosure url="https://cdn.example/a.mp3" type="audio/mpeg" length="1"/>'),
   item(body).replace('titular-de-prueba', 'otro-titular'),
   item(body).replace('https://api.jayfonseca.com/titular-de-prueba/', 'https://evil.test/x/'),
   item(body).replace('/titular-de-prueba/', '/podcast/episodio-uno/'),
  ), source, seen);
  expect(result.total).toBe(4);
  expect(result.items.map(row => row.url)).toEqual(['https://jayfonseca.com/otro-titular']);
 });
});

describe('Jay Fonseca image selection', () => {
 const emoji = (code: string) => `<img src="https://s.w.org/images/core/emoji/17.0.2/72x72/${code}.png" alt="x" class="wp-smiley" />`;
 const photo = 'https://api.jayfonseca.com/wp-content/uploads/2026/11/foto.jpg';
 const parseOne = (body: string, extra = '') => parseJayFonsecaFeed(rss(item(body, extra)), source, seen).items[0];
 it('treats WordPress emoji glyphs as placeholders and nothing else on s.w.org', () => {
  expect(publisherPlaceholder('https://s.w.org/images/core/emoji/17.0.2/72x72/2696.png')).toBe(true);
  expect(publisherPlaceholder('https://s.w.org/images/other/pic.png')).toBe(false);
  expect(publisherPlaceholder('https://example.com/images/core/emoji/x.png')).toBe(false);
  expect(publisherPlaceholder('https://www.metro.pr/og-default.jpg')).toBe(true);
 });
 it('skips a leading emoji and uses the real photograph that follows it', () => {
  const row = parseOne(`<description><![CDATA[${emoji('2696')} Una descripción con emoji y texto suficiente.]]></description><content:encoded><![CDATA[<p>${emoji('1f440')}</p><img src="${photo}" alt=""/>]]></content:encoded>`);
  expect(row.image).toBe(photo);
 });
 it('leaves the image empty when emoji glyphs are the only images', () => {
  const row = parseOne(`<description><![CDATA[${emoji('2696')} Una descripción con emoji y texto suficiente.]]></description><content:encoded><![CDATA[<p>${emoji('1f440')}</p>]]></content:encoded>`);
  expect(row.image).toBe('');
  expect(row.summary).toBe('Una descripción con emoji y texto suficiente.');
 });
 it('prefers feed media and falls back to the body only when the description has no usable text', () => {
  expect(parseOne('<description>Una descripción más larga que veinte caracteres.</description>', `<media:thumbnail url="${photo}"/>`).image).toBe(photo);
  expect(parseOne('<description>Una descripción más larga que veinte caracteres.</description>', `<enclosure url="${photo}" type="image/jpeg" length="1"/>`).image).toBe(photo);
  const fromBody = parseOne(`<description></description><content:encoded><![CDATA[<p>${PROSE}</p><img src="${photo}"/>]]></content:encoded>`);
  expect(fromBody.image).toBe(photo);
  expect(fromBody.summary.length).toBeLessThanOrEqual(300);
  expect(fromBody.summary.endsWith('…')).toBe(true);
 });
 it('ignores data-src lazy attributes, skips wp-smiley on any host, and handles malformed img runs linearly', () => {
  const lazyOnly = parseOne(`<description>Una descripción más larga que veinte caracteres.</description><content:encoded><![CDATA[<p>${PROSE}</p><img data-src="${photo}" alt="lazy"/>]]></content:encoded>`);
  expect(lazyOnly.image).toBe('');
  const smileyThenPhoto = parseOne(`<description>Una descripción más larga que veinte caracteres.</description><content:encoded><![CDATA[<p>${PROSE}</p><img class="emoji wp-smiley" src="https://cdn.example/emoji.png"/><img data-src="https://cdn.example/lazy.jpg" src="${photo}"/>]]></content:encoded>`);
  expect(smileyThenPhoto.image).toBe(photo);
  const t0 = performance.now();
  const malformed = parseOne(`<description>Una descripción más larga que veinte caracteres.</description><content:encoded><![CDATA[<p>${PROSE}</p>${'<img '.repeat(30_000)}<img src="${photo}"/>]]></content:encoded>`);
  expect(performance.now() - t0).toBeLessThan(250);
  expect(malformed.image).toBe('');
 });
});

describe('Jay Fonseca malformed and empty feeds', () => {
 it('throws for a document that is not RSS or Atom', () => {
  expect(() => parseJayFonsecaFeed('<html><body>Maintenance</body></html>', source, seen)).toThrow('Invalid feed: jayfonseca');
  expect(() => parseJayFonsecaFeed('', source, seen)).toThrow('Invalid feed: jayfonseca');
 });
 it('reports zero raw items for an empty channel and skips rows without a link or title', () => {
  expect(parseJayFonsecaFeed(rss(), source, seen)).toEqual({ total: 0, items: [] });
  expect(parseJayFonsecaFeed(rss('<item><title>Sin enlace</title></item>', '<item><link>https://api.jayfonseca.com/sin-titulo/</link></item>'), source, seen)).toEqual({ total: 0, items: [] });
 });
});

describe('Jay Fonseca refresh (SQLite-backed D1)', () => {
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
 const serve = (body: string, status = 200) => {
  const requests: { url: string; headers?: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: URL, init?: RequestInit) => {
   const url = input.toString();
   requests.push({ url, headers: init?.headers as Record<string, string> | undefined });
   return url === jayfonsecaFeed ? new Response(body, { status, headers: { etag: '"jf1"' } }) : new Response('', { status: 503 });
  }));
  return requests;
 };
 const state = (DB: D1Database) => DB.prepare('SELECT status,error,failures,item_count,last_ok,etag FROM feed_state WHERE source=?').bind('jayfonseca').first<any>();

 it('records a healthy scan with zero items when the batch is video-only', async () => {
  const DB = database(), now = Date.parse('2026-11-29T23:00:00Z');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const requests = serve(videoXml);
  await refresh({ DB });
  expect(await state(DB)).toMatchObject({ status: 200, error: null, failures: 0, item_count: 0, last_ok: now, etag: '"jf1"' });
  expect((await DB.prepare("SELECT COUNT(*) AS n FROM articles WHERE source='jayfonseca'").first<any>()).n).toBe(0);
  const mine = requests.filter(r => r.url === jayfonsecaFeed);
  expect(mine).toHaveLength(1);
  expect(mine[0].headers?.['User-Agent']).toBe('news.dev.pr/1.0 (+https://news.dev.pr/about)');
  expect(requests.some(r => r.url.includes('jayfonseca.com') && r.url.includes('?'))).toBe(false);
 });

 it('ingests the written breaking-news posts and queues them for the English edition', async () => {
  const DB = database(), now = Date.parse('2026-11-24T12:00:00Z');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  serve(writtenXml);
  const AI = { run: vi.fn(async (_model: unknown, options?: { messages?: { role: string; content: string }[] }) => {
   const input = JSON.parse(options!.messages!.find(m => m.role === 'user')!.content) as { id: number; source: string }[];
   return { response: { articles: input.map(row => ({ id: row.id, title: `English headline ${row.id}`, summary: `A faithful English excerpt ${row.id}.` })) } };
  }) };
  await refresh({ DB, AI: AI as any });
  // Only posts inside the 14-day window are stored (Nov 23, 20, 20, 12 and 11).
  const rows = (await DB.prepare("SELECT url,payload,translation FROM articles WHERE source='jayfonseca' ORDER BY published_at DESC").all<any>()).results;
  expect(rows).toHaveLength(5);
  expect(rows.every(row => /^https:\/\/jayfonseca\.com\/[a-z0-9-]+$/.test(row.url))).toBe(true);
  expect((await state(DB)).item_count).toBe(10);
  expect(await state(DB)).toMatchObject({ status: 200, error: null, failures: 0 });
  const payload = JSON.parse(rows[0].payload);
  expect(payload).toMatchObject({ source: 'jayfonseca', originalLanguage: 'es', observed: false });
  // Spanish originals share the Spanish→English queue; the reverse (English→Spanish) queue never claims them.
  const claimed = (await DB.prepare("SELECT translation FROM articles WHERE source='jayfonseca'").all<any>()).results;
  expect(claimed.every(row => row.translation && JSON.parse(row.translation).title.startsWith('English headline') && !JSON.parse(row.translation).target)).toBe(true);
  const prompts = AI.run.mock.calls.map(([, options]) => options!.messages!.find(m => m.role === 'system')!.content);
  expect(prompts.every(content => content.includes('Spanish input'))).toBe(true);
 });

 it('still reports an outage for a feed that contains no raw items or is not RSS', async () => {
  const DB = database(), now = Date.parse('2026-11-29T23:00:00Z');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  serve(rss());
  await refresh({ DB });
  expect(await state(DB)).toMatchObject({ error: 'Feed contained no usable articles', failures: 1 });
  vi.spyOn(Date, 'now').mockReturnValue(now + 4 * 3600000 + 1);
  serve('<html>Not a feed</html>');
  await refresh({ DB });
  expect(await state(DB)).toMatchObject({ error: 'Invalid feed: jayfonseca', failures: 2 });
  vi.spyOn(Date, 'now').mockReturnValue(now + 8 * 3600000 + 2);
  serve('', 500);
  await refresh({ DB });
  expect(await state(DB)).toMatchObject({ error: 'HTTP 500', failures: 3 });
 });
});

describe('Jay Fonseca public pages', () => {
 const state = { url: jayfonsecaFeed, source: 'jayfonseca', etag: null, modified: null, last_checked: seen, last_ok: seen, status: 200, error: null, failures: 0, next_check: seen, item_count: 0 };
 const rows = parseJayFonsecaFeed(writtenXml, source, seen).items;
 it('labels the source on /fuentes in both languages', async () => {
  const es = await renderer.fetch(new Request('https://news.dev.pr/fuentes'), { items: rows, translations: {}, feeds: [state] }).text();
  const en = await renderer.fetch(new Request('https://news.dev.pr/fuentes?lang=en'), { items: rows, translations: {}, feeds: [state] }).text();
  expect(es).toContain('Jay Fonseca');
  expect(es).toContain('Español · RSS · solo noticias escritas');
  expect(en).toContain('Spanish · RSS · written news only');
  expect(es).toContain('href="/?source=jayfonseca&amp;lang=es"');
  expect(es).toContain('Disponible'); // a zero-item healthy scan is available, not an outage
 });
 it('explains the written-news-only coverage on /comparar and dates the registration', async () => {
  expect(subscribedOn.jayfonseca).toBe('2026-11-29');
  const live = { items: rows, translations: {}, feeds: [state], sourceClicks: null } as never;
  const es = await renderer.fetch(new Request('https://news.dev.pr/comparar'), live).text();
  const en = await renderer.fetch(new Request('https://news.dev.pr/comparar?lang=en'), live).text();
  expect(es).toContain('registrado el 29 de noviembre de 2026');
  expect(es).toContain('excluye pódcasts y promociones o videos de YouTube');
  expect(en).toContain('registered on November 29, 2026');
  expect(en).toContain('podcasts and YouTube videos/promos are excluded');
  const report = buildComparison(rows, [{ source: 'jayfonseca', last_ok: seen, error: null }], {}, seen);
  const outlet = report.newsrooms.find(row => row.id === 'jayfonseca')!;
  expect(outlet.total).toBe(3); // the three posts inside the 14-day window ending Nov 29
  expect(outlet.days.some(day => day.missing)).toBe(true); // days before registration are dashes
  expect(renderComparison(report, 'es')).toContain('Jay Fonseca');
 });
});
