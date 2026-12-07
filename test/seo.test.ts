import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { XMLValidator } from 'fast-xml-parser';
import renderer from '../src/render';
import worker from '../src/index';
import { discovery } from '../src/discovery';
import { canonicalRedirect, storyJsonLd } from '../src/seo';
import { key as lighterKey, valid as validLighter } from '../src/lighter';
import { sitemapRoute, SITEMAP_LIMIT, storyPermalink, type SyndicationEnv } from '../src/syndication';
import type { Env } from '../src/ingest';
import type { Item } from '../src/parse';
import { localUrl, type Translation } from '../src/i18n';

const headOf = (html: string) => html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
const html = async (path: string, extra: Record<string, unknown> = {}, origin = 'https://news.dev.pr') =>
  headOf(await (await renderer.fetch(new Request(origin + path), { items: [], translations: {}, feeds: [], ...extra })).text());

const ORIGIN = 'https://news.dev.pr';
const alternate = (lang: string, href: string) => `<link rel="alternate" hreflang="${lang}" href="${href}">`;
const pair = (es: string, en: string) =>
  alternate('es', es) + alternate('en', en) + alternate('x-default', es);

function extractJsonLd(pageHtml: string): Record<string, unknown>[] {
  const matches = [...pageHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  return matches.map(m => JSON.parse(m[1]!) as Record<string, unknown>);
}

function fullDb() {
  const sql = new DatabaseSync(':memory:');
  for (const migration of [
    '0001_live.sql',
    '0002_archive.sql',
    '0003_search_clicks.sql',
    '0007_queue_history.sql',
    '0008_click_totals.sql',
    '0009_alerts.sql',
    '0011_lighter.sql',
    '0019_source_suggestions.sql',
  ]) {
    sql.exec(readFileSync(`migrations/${migration}`, 'utf8'));
  }
  function prepare(text: string): any {
    let args: any[] = [];
    return {
      bind(...v: any[]) { args = v; return this; },
      async first() { return sql.prepare(text).get(...args) ?? null; },
      async all() { return { results: sql.prepare(text).all(...args) }; },
      async run() { return { meta: { changes: Number(sql.prepare(text).run(...args).changes) } }; },
    };
  }
  const DB = { prepare, async batch(statements: any[]) { return Promise.all(statements.map(s => s.run())); } } as unknown as D1Database;
  return { sql, env: { DB } as unknown as Env };
}

describe('hreflang and canonical', () => {
  it('points the Spanish and English home at each other, with x-default on the Spanish URL', async () => {
    const es = await html('/');
    const en = await html('/en');
    const links = pair(`${ORIGIN}/`, `${ORIGIN}/en`);
    expect(es).toContain(`<link rel="canonical" href="${ORIGIN}/">`);
    expect(es).toContain(links);
    expect(en).toContain(`<link rel="canonical" href="${ORIGIN}/en">`);
    expect(en).toContain(links);
    expect(es).not.toContain('lang=es');
    expect(en).not.toContain('lang=en');
    expect(es).not.toContain('name="robots"');
    expect(en).not.toContain('name="robots"');
    expect(es.match(/rel="canonical"/g)).toHaveLength(1);
    expect(en.match(/rel="alternate"/g)).toHaveLength(3);
  });

  it('uses the same pair on a section, and canonicalizes pagination to that page', async () => {
    const es = await html('/s/politica');
    const en = await html('/en/s/politica');
    const links = pair(`${ORIGIN}/s/politica`, `${ORIGIN}/en/s/politica`);
    expect(es).toContain(`<link rel="canonical" href="${ORIGIN}/s/politica">`);
    expect(es).toContain(links);
    expect(en).toContain(`<link rel="canonical" href="${ORIGIN}/en/s/politica">`);
    expect(en).toContain(links);
    const page = await html('/s/politica?page=2&utm_source=x');
    const pageEn = await html('/en/s/politica?utm_campaign=1&page=2');
    const pageLinks = pair(`${ORIGIN}/s/politica?page=2`, `${ORIGIN}/en/s/politica?page=2`);
    expect(page).toContain(`<link rel="canonical" href="${ORIGIN}/s/politica?page=2">`);
    expect(page).toContain(pageLinks);
    expect(pageEn).toContain(`<link rel="canonical" href="${ORIGIN}/en/s/politica?page=2">`);
    expect(pageEn).toContain(pageLinks);
    expect(await html('/s/politica?page=1')).toContain(`<link rel="canonical" href="${ORIGIN}/s/politica">`);
    expect(await html('/?fbclid=abc')).toContain(`<link rel="canonical" href="${ORIGIN}/">`);
    expect(await html('/en?utm_source=newsletter')).toContain(`<link rel="canonical" href="${ORIGIN}/en">`);
  });

  it('adds hreflang beside the story canonical, pins PUBLIC_ORIGIN even on alternate hosts, and omits English when unavailable', async () => {
    const item: Item = {
      url: 'https://example.org/noticel/horario', source: 'noticel', title: 'Titular con & "comillas"', summary: 'Extracto.',
      image: '', time: Date.now(), observed: false, section: 'politica', reason: 'test',
    };
    const english: Translation = { originalTitle: item.title, originalSummary: item.summary, title: 'Headline', summary: 'Excerpt.' };
    // Even when requested through a preview/alternate origin, canonical & alternates stay on https://news.dev.pr.
    const spanish = await html('/story/7', { items: [item], story: true, storyIds: { [item.url]: 7 } }, 'https://preview.example.dev');
    expect(spanish.match(/rel="canonical"/g)).toHaveLength(1);
    expect(spanish).toContain(`<link rel="canonical" href="${ORIGIN}/story/7">`);
    expect(spanish).toContain(alternate('es', `${ORIGIN}/story/7`));
    expect(spanish).toContain(alternate('x-default', `${ORIGIN}/story/7`));
    expect(spanish).not.toContain('hreflang="en"');
    expect(spanish).not.toContain('preview.example.dev');
    expect(spanish).toContain('property="og:title"');

    const unavailable = await renderer.fetch(new Request(`${ORIGIN}/en/story/7`), { items: [item], translations: {}, feeds: [], story: true });
    expect(unavailable.status).toBe(404);
    const unavailableHtml = await unavailable.text();
    const unavailableHead = headOf(unavailableHtml);
    expect(unavailableHead).not.toContain('rel="alternate"');
    expect(unavailableHead).not.toContain('rel="canonical"');
    expect(unavailableHtml).toContain('Story unavailable in this language');
    expect(unavailableHtml).toContain('href="/story/7"');

    const ready = { items: [item], translations: { [item.url]: english }, story: true, storyIds: { [item.url]: 7 } };
    const es = await html('/story/7', ready, 'https://preview.example.dev');
    const en = await html('/en/story/7', ready, 'https://preview.example.dev');
    const links = pair(`${ORIGIN}/story/7`, `${ORIGIN}/en/story/7`);
    expect(es).toContain(links);
    expect(en).toContain(links);
    expect(en.match(/rel="canonical"/g)).toHaveLength(1);
    expect(en).toContain(`<link rel="canonical" href="${ORIGIN}/en/story/7">`);
    expect(en).not.toContain('preview.example.dev');
    expect(es).not.toContain('name="robots"');
    expect(en).not.toContain('name="robots"');
  });

  it('keeps the other public pages indexable in both editions', async () => {
    const archive = { rows: [], next: null, date: '' };
    for (const path of ['/about', '/fuentes', '/comparar', '/signup', '/archive']) {
      const es = await html(path, path === '/archive' ? { archive } : {}, 'https://preview.example.dev');
      const en = await html('/en' + path, path === '/archive' ? { archive } : {}, 'https://preview.example.dev');
      expect(es, path).toContain(`<link rel="canonical" href="${ORIGIN}${path}">`);
      expect(es, path).toContain(pair(`${ORIGIN}${path}`, `${ORIGIN}/en${path}`));
      expect(en, path).toContain(`<link rel="canonical" href="${ORIGIN}/en${path}">`);
      expect(es, path).not.toContain('name="robots"');
      expect(en, path).not.toContain('name="robots"');
    }
  });
});

describe('noindex and /click redirects', () => {
  const robots = '<meta name="robots" content="noindex,follow">';

  it('marks source filters and search pages noindex,follow in both editions', async () => {
    for (const path of [
      '/?source=noticel',
      '/en?source=noticel',
      '/s/politica?source=noticel',
      '/en/s/politica?source=noticel',
      '/search',
      '/en/search',
      '/en/search?q=luz&page=2',
    ]) {
      const head = await html(path);
      expect(head, path).toContain(robots);
      expect(head, path).not.toContain('rel="canonical"');
      expect(head, path).not.toContain('rel="alternate"');
    }
    const home = await html('/');
    expect(home).not.toContain('name="robots"');
    expect(home).toContain('rel="canonical"');
  });

  it('marks stats, the hall, filtered archive, and ?satire=1 stories noindex without blocking plain pages', async () => {
    const archive = { rows: [], next: null, date: '2026-11-01' };
    const storyItem: Item = {
      url: 'https://example.org/noticel/satire-noindex', source: 'noticel', title: 'Titular', summary: 'Extracto.',
      image: '', time: Date.now(), observed: false, section: 'politica', reason: 'test',
    };
    const english: Translation = { originalTitle: storyItem.title, originalSummary: storyItem.summary, title: 'Headline', summary: 'Excerpt.' };
    const heads = [
      await html('/hall', { hall: [] }),
      await html('/en/hall', { hall: [] }),
      await html('/stats'),
      await html('/en/stats'),
      await html('/archive?date=2026-11-01', { archive }),
      await html('/en/archive?date=2026-11-01', { archive }),
      await html('/archive?before=10', { archive }),
    ];
    for (const head of heads) {
      expect(head).toContain(robots);
      expect(head).not.toContain('rel="canonical"');
    }
    const satireEs = await html('/story/7?satire=1', { items: [storyItem], story: true, storyIds: { [storyItem.url]: 7 } });
    const satireEn = await html('/en/story/7?satire=1', { items: [storyItem], translations: { [storyItem.url]: english }, story: true, storyIds: { [storyItem.url]: 7 } });
    expect(satireEs).toContain(robots);
    expect(satireEn).toContain(robots);
    const plain = await html('/en/archive', { archive: { rows: [], next: null, date: '' } });
    expect(plain).not.toContain('name="robots"');
    expect(plain).toContain(`<link rel="canonical" href="${ORIGIN}/en/archive">`);
  });

  it('keeps /click?id= and /click?url= as 302 redirects to the original outlet', async () => {
    const { sql, env } = fullDb();
    const target = 'https://www.noticel.com/gobierno/prueba/';
    const now = Date.now();
    const entry: Item = { url: target, source: 'noticel', title: 'Prueba', summary: 'Resumen.', image: '', time: now - 60_000, observed: false, section: 'politica', reason: 'test' };
    sql.prepare('INSERT INTO articles(url,source,payload,first_seen,updated_at,published_at) VALUES(?,?,?,?,?,?)')
      .run(entry.url, entry.source, JSON.stringify(entry), entry.time, entry.time, entry.time);
    const id = (sql.prepare('SELECT id FROM story_ids WHERE url=?').get(entry.url) as { id: number }).id;

    const byId = await worker.fetch(new Request(`${ORIGIN}/click?id=${id}`, { redirect: 'manual' }), env);
    expect(byId.status).toBe(302);
    expect(byId.headers.get('Location')).toBe(target);

    const byUrl = await worker.fetch(new Request(`${ORIGIN}/click?url=${encodeURIComponent(target)}`, { redirect: 'manual' }), env);
    expect(byUrl.status).toBe(302);
    expect(byUrl.headers.get('Location')).toBe(target);
  });
});

describe('routing, internal links, and zero ?lang= across all public pages', () => {
  it('serves all Spanish and English routes with zero ?lang= in HTML and exact twin language switchers', async () => {
    const { sql, env } = fullDb();
    const now = Date.now();
    const bilingual: Item = {
      url: 'https://www.noticel.com/gobierno/bilingue/',
      source: 'noticel',
      title: 'Titular bilingüe en política',
      summary: 'Extracto bilingüe de prueba.',
      image: 'https://img.example/bilingue.jpg',
      time: now - 60_000,
      observed: false,
      section: 'politica',
      reason: 'test',
    };
    const translation: Translation = {
      originalTitle: bilingual.title,
      originalSummary: bilingual.summary,
      title: 'Bilingual politics headline',
      summary: 'Bilingual test excerpt.',
    };
    sql.prepare('INSERT INTO articles(url,source,payload,translation,first_seen,updated_at,published_at) VALUES(?,?,?,?,?,?,?)')
      .run(bilingual.url, bilingual.source, JSON.stringify(bilingual), JSON.stringify(translation), bilingual.time, bilingual.time, bilingual.time);
    const id = (sql.prepare('SELECT id FROM story_ids WHERE url=?').get(bilingual.url) as { id: number }).id;

    const routePairs: [string, string][] = [
      ['/', '/en'],
      [`/story/${id}`, `/en/story/${id}`],
      ['/s/politica', '/en/s/politica'],
      ['/about', '/en/about'],
      ['/archive', '/en/archive'],
      ['/fuentes', '/en/fuentes'],
      ['/signup', '/en/signup'],
      ['/comparar', '/en/comparar'],
      ['/search', '/en/search'],
      ['/alerts', '/en/alerts'],
      ['/sugerir', '/en/sugerir'],
    ];

    for (const [esPath, enPath] of routePairs) {
      const esRes = await worker.fetch(new Request(`${ORIGIN}${esPath}`), env);
      const enRes = await worker.fetch(new Request(`${ORIGIN}${enPath}`), env);
      expect(esRes.status, esPath).toBe(200);
      expect(enRes.status, enPath).toBe(200);

      const esHtml = await esRes.text();
      const enHtml = await enRes.text();

      expect(esHtml, esPath).toMatch(/<html lang="es(?:-PR)?">/);
      expect(enHtml, enPath).toContain('<html lang="en">');

      // Zero legacy ?lang= or &lang= anywhere in generated HTML.
      expect(esHtml, esPath).not.toMatch(/(\?|&|amp;)lang=/);
      expect(enHtml, enPath).not.toMatch(/(\?|&|amp;)lang=/);

      // Language switcher <a> tags must point to exact twin paths.
      const esNav = esHtml.match(/<nav class="languages"[\s\S]*?<\/nav>/)?.[0] ?? '';
      const enNav = enHtml.match(/<nav class="languages"[\s\S]*?<\/nav>/)?.[0] ?? '';
      expect(esNav, esPath).toContain(`href="${esPath}" lang="es" hreflang="es" aria-current="true"`);
      expect(esNav, esPath).toContain(`href="${enPath}" lang="en" hreflang="en" aria-current="false"`);
      expect(enNav, enPath).toContain(`href="${esPath}" lang="es" hreflang="es" aria-current="false"`);
      expect(enNav, enPath).toContain(`href="${enPath}" lang="en" hreflang="en" aria-current="true"`);
    }

    // Collapses leading slashes after /en so language switcher never emits protocol-relative hrefs.
    expect(localUrl('/en//evil.com', 'es')).toBe('/evil.com');
    const slash404 = await worker.fetch(new Request(`${ORIGIN}/en//evil.com`), env);
    expect(slash404.status).toBe(404);
    const slashNav = (await slash404.text()).match(/<nav class="languages"[\s\S]*?<\/nav>/)?.[0] ?? '';
    expect(slashNav).not.toContain('href="//');
    expect(slashNav).toContain('href="/evil.com"');

    // Unkeyed tracking parameters do not leak into the language switcher (or cached HTML), while
    // meaningful page params (source, page) are preserved across editions.
    const trackedHtml = await (await worker.fetch(new Request(`${ORIGIN}/?fbclid=abc`), env)).text();
    const trackedNav = trackedHtml.match(/<nav class="languages"[\s\S]*?<\/nav>/)?.[0] ?? '';
    expect(trackedNav).not.toContain('fbclid');
    expect(trackedNav).toContain('href="/en"');
    const filteredHtml = await (await worker.fetch(new Request(`${ORIGIN}/s/politica?source=noticel&page=2`), env)).text();
    const filteredNav = filteredHtml.match(/<nav class="languages"[\s\S]*?<\/nav>/)?.[0] ?? '';
    expect(filteredNav).toContain('href="/en/s/politica?source=noticel&amp;page=2"');
  });
});

describe('story 404 distinction: unknown ID vs unavailable in language', () => {
  it('distinguishes unknown story IDs from Spanish-only stories requested at /en/story/<id>', async () => {
    const { sql, env } = fullDb();
    const now = Date.now();
    const spanishOnly: Item = {
      url: 'https://www.noticel.com/gobierno/solo-es/',
      source: 'noticel',
      title: 'Noticia solamente en español',
      summary: 'Extracto solamente en español.',
      image: '',
      time: now - 60_000,
      observed: false,
      section: 'politica',
      reason: 'test',
    };
    sql.prepare('INSERT INTO articles(url,source,payload,first_seen,updated_at,published_at) VALUES(?,?,?,?,?,?)')
      .run(spanishOnly.url, spanishOnly.source, JSON.stringify(spanishOnly), spanishOnly.time, spanishOnly.time, spanishOnly.time);
    const id = (sql.prepare('SELECT id FROM story_ids WHERE url=?').get(spanishOnly.url) as { id: number }).id;

    // Unknown ID in Spanish -> 404 "Noticia no encontrada", distinct from language-unavailable copy.
    const unknownEs = await worker.fetch(new Request(`${ORIGIN}/story/99999`), env);
    expect(unknownEs.status).toBe(404);
    const unknownEsHtml = await unknownEs.text();
    expect(unknownEsHtml).toContain('Noticia no encontrada');
    expect(unknownEsHtml).not.toContain('en este idioma');
    expect(unknownEsHtml).not.toContain('application/ld+json');

    // Unknown ID in English -> 404 "Story not found", distinct from language-unavailable copy.
    const unknownEn = await worker.fetch(new Request(`${ORIGIN}/en/story/99999`), env);
    expect(unknownEn.status).toBe(404);
    const unknownEnHtml = await unknownEn.text();
    expect(unknownEnHtml).toContain('Story not found');
    expect(unknownEnHtml).not.toContain('in this language');
    expect(unknownEnHtml).not.toContain('application/ld+json');

    // Existing untranslated Spanish story at /story/<id> -> 200.
    const existingEs = await worker.fetch(new Request(`${ORIGIN}/story/${id}`), env);
    expect(existingEs.status).toBe(200);

    // Same untranslated Spanish story at /en/story/<id> -> 404 "Story unavailable in this language" with link to /story/<id>.
    const unavailableEn = await worker.fetch(new Request(`${ORIGIN}/en/story/${id}`), env);
    expect(unavailableEn.status).toBe(404);
    const unavailableEnHtml = await unavailableEn.text();
    expect(unavailableEnHtml).toContain('Story unavailable in this language');
    expect(unavailableEnHtml).not.toContain('Story not found');
    expect(unavailableEnHtml).toContain(`href="/story/${id}"`);
    expect(unavailableEnHtml).not.toContain('application/ld+json');
    expect(unavailableEnHtml).not.toContain('rel="canonical"');
  });
});

describe('NewsArticle JSON-LD', () => {
  const publishedMs = Date.parse('2026-11-18T14:30:00.000Z');
  const hostileTitle = 'Titular </script><script>alert(1)</script> & "comillas" \u2028\u2029';
  const satireEs = 'El titular se quedó mirando sus propias comillas con calma y sin ninguna prisa.';
  const satireEn = 'The headline stared at its own script tag with remarkable bureaucratic calm today.';
  const storyItem: Item = {
    url: 'https://example.org/noticel/jsonld',
    source: 'noticel',
    title: hostileTitle,
    summary: 'Extracto original.',
    image: 'https://img.example/story.jpg',
    time: publishedMs,
    observed: false,
    section: 'politica',
    reason: 'test',
  };
  const english: Translation = {
    originalTitle: storyItem.title,
    originalSummary: storyItem.summary,
    title: 'Headline </script> & "quotes"',
    summary: 'English excerpt.',
  };

  it('emits valid NewsArticle JSON-LD on 200 Spanish and English story pages with XSS-safe escaping', async () => {
    const esPage = await (await renderer.fetch(new Request(`${ORIGIN}/story/7`), {
      items: [storyItem],
      translations: { [storyItem.url]: english },
      feeds: [],
      story: true,
      storyIds: { [storyItem.url]: 7 },
    })).text();
    // Raw </script> and & must be unicode-escaped inside the JSON-LD script block.
    const rawEsScript = esPage.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? '';
    expect(rawEsScript).toBeTruthy();
    expect(rawEsScript).not.toContain('</script>');
    expect(rawEsScript).not.toContain('<');
    expect(rawEsScript).not.toContain('>');
    expect(rawEsScript).not.toContain('&');
    expect(rawEsScript).not.toContain('\u2028');
    expect(rawEsScript).not.toContain('\u2029');
    expect(rawEsScript).toContain('\\u003c/script\\u003e');
    expect(rawEsScript).toContain('\\u0026');

    const [esLd] = extractJsonLd(esPage);
    expect(esLd).toEqual({
      '@context': 'https://schema.org',
      '@type': 'NewsArticle',
      headline: hostileTitle,
      datePublished: '2026-11-18T14:30:00.000Z',
      publisher: { '@type': 'Organization', name: 'news.dev.pr', url: ORIGIN },
      url: `${ORIGIN}/story/7`,
      inLanguage: 'es-PR',
      image: 'https://img.example/story.jpg',
    });

    const enPage = await (await renderer.fetch(new Request(`${ORIGIN}/en/story/7`), {
      items: [storyItem],
      translations: { [storyItem.url]: english },
      feeds: [],
      story: true,
      storyIds: { [storyItem.url]: 7 },
    })).text();
    const [enLd] = extractJsonLd(enPage);
    expect(enLd).toEqual({
      '@context': 'https://schema.org',
      '@type': 'NewsArticle',
      headline: english.title,
      datePublished: '2026-11-18T14:30:00.000Z',
      publisher: { '@type': 'Organization', name: 'news.dev.pr', url: ORIGIN },
      url: `${ORIGIN}/en/story/7`,
      inLanguage: 'en',
      image: 'https://img.example/story.jpg',
    });

    // Direct helper escapes dangerous sequences cleanly.
    const tag = storyJsonLd({ headline: '</script>&<>', url: `${ORIGIN}/story/1`, inLanguage: 'es-PR' });
    expect(tag).not.toContain('</script>&');
    expect(extractJsonLd(tag)[0]?.headline).toBe('</script>&<>');
  });

  it('omits JSON-LD on 404s and non-story pages, and never leaks satire text into JSON-LD', async () => {
    expect(validLighter(satireEs, storyItem, 'es')).toBe(true);
    expect(validLighter(satireEn, storyItem, 'en')).toBe(true);
    const lighter = { [lighterKey(storyItem, 'es')]: satireEs, [lighterKey(storyItem, 'en')]: satireEn };

    // Even on ?satire=1 (where satire is pre-opened on the page), JSON-LD must never include satire text.
    const satirePageEs = await (await renderer.fetch(new Request(`${ORIGIN}/story/7?satire=1`), {
      items: [storyItem], translations: { [storyItem.url]: english }, feeds: [], story: true, storyIds: { [storyItem.url]: 7 }, lighter,
    })).text();
    const esLdRaw = satirePageEs.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? '';
    expect(esLdRaw).toBeTruthy();
    expect(esLdRaw).not.toContain(satireEs);
    expect(esLdRaw).not.toContain('comillas con calma');

    const satirePageEn = await (await renderer.fetch(new Request(`${ORIGIN}/en/story/7?satire=1`), {
      items: [storyItem], translations: { [storyItem.url]: english }, feeds: [], story: true, storyIds: { [storyItem.url]: 7 }, lighter,
    })).text();
    const enLdRaw = satirePageEn.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? '';
    expect(enLdRaw).toBeTruthy();
    expect(enLdRaw).not.toContain(satireEn);

    // Non-story pages emit zero JSON-LD.
    for (const path of ['/', '/en', '/s/politica', '/en/s/politica', '/about', '/en/about']) {
      const pageHtml = await (await renderer.fetch(new Request(`${ORIGIN}${path}`), {
        items: [storyItem], translations: { [storyItem.url]: english }, feeds: [],
      })).text();
      expect(pageHtml, path).not.toContain('application/ld+json');
    }

    // 404 story pages (unknown ID and unavailable in language) emit zero JSON-LD.
    const unknown = await renderer.fetch(new Request(`${ORIGIN}/story/99999`), { items: [], translations: {}, feeds: [], story: true });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).not.toContain('application/ld+json');

    const untranslated = await renderer.fetch(new Request(`${ORIGIN}/en/story/7`), { items: [storyItem], translations: {}, feeds: [], story: true });
    expect(untranslated.status).toBe(404);
    expect(await untranslated.text()).not.toContain('application/ld+json');
  });
});

describe('sitemap alternates', () => {
  const NOW = Date.parse('2026-11-14T05:00:00Z');

  function setup() {
    const sql = new DatabaseSync(':memory:');
    for (const migration of ['0001_live.sql', '0002_archive.sql', '0003_search_clicks.sql']) sql.exec(readFileSync(`migrations/${migration}`, 'utf8'));
    function prepare(text: string): any {
      let args: any[] = [];
      return { bind(...v: any[]) { args = v; return this; }, async first() { return sql.prepare(text).get(...args) ?? null; }, async all() { return { results: sql.prepare(text).all(...args) }; }, async run() { return { meta: { changes: Number(sql.prepare(text).run(...args).changes) } }; } };
    }
    const DB = { prepare, async batch(statements: any[]) { return Promise.all(statements.map(s => s.run())); } } as unknown as D1Database;
    return { sql, env: { DB } as SyndicationEnv };
  }

  const item = (url: string, title: string, source = 'noticel'): Item =>
    ({ url, source, title, summary: 'Resumen.', image: '', time: NOW - 3_600_000, observed: false, section: 'otras', reason: 'test' });

  function seed(sql: DatabaseSync, entry: Item, translation: Translation | null = null) {
    sql.prepare('INSERT INTO articles(url,source,payload,translation,first_seen,updated_at,published_at) VALUES(?,?,?,?,?,?,?)')
      .run(entry.url, entry.source, JSON.stringify(entry), translation ? JSON.stringify(translation) : null, entry.time, entry.time, entry.time);
    return (sql.prepare('SELECT id FROM story_ids WHERE url=?').get(entry.url) as { id: number }).id;
  }

  it('validates as XML, emits clean path URLs with zero ?lang=, omits untranslated/corrupt stories, and keeps robots.txt open', async () => {
    const { sql, env } = setup();
    const spanish = item('https://example.com/es/', 'Solo español');
    const translated = item('https://example.com/both/', 'Titular original');
    const english = item('https://example.com/en/', 'Already English', 'sjds');
    const stale = item('https://example.com/stale/', 'Sin cambio');
    const esId = seed(sql, spanish);
    const bothId = seed(sql, translated, { originalTitle: translated.title, originalSummary: translated.summary, title: 'Original headline', summary: 'English summary.' });
    const enId = seed(sql, english);
    const staleId = seed(sql, stale, { originalTitle: stale.title, originalSummary: stale.summary, title: stale.title, summary: stale.summary });
    // Corrupt row (cannot render a current item -> would 404): sitemap must omit it completely.
    const brokenId = seed(sql, item('https://example.com/broken/', 'Broken'));
    sql.exec('DROP TRIGGER archive_changed_article; DROP TRIGGER articles_fts_upd;');
    sql.prepare('UPDATE articles SET payload=? WHERE url=?').run('{not-json', 'https://example.com/broken/');

    const response = await sitemapRoute(new Request(`${ORIGIN}/sitemap.xml`), env, NOW);
    const xml = await response!.text();
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
    expect(xml).toContain('<xhtml:link rel="alternate" hreflang="es"');
    expect(xml).toContain('<xhtml:link rel="alternate" hreflang="en"');
    expect(xml).toContain('<xhtml:link rel="alternate" hreflang="x-default"');
    expect(xml).not.toMatch(/(\?|&|amp;)lang=/);
    expect(xml).not.toContain('example.com/');
    expect(xml).not.toContain('/search');
    expect(xml).not.toContain('/stats');
    expect(xml).not.toContain('/hall');
    expect(xml).not.toContain('/click');
    expect(xml).not.toContain('source=');
    expect(xml).not.toContain('satire=');
    expect(xml).not.toContain(`/story/${brokenId}`);
    expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#39;|apos;)/);

    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]!);
    // Every listed <loc> must be canonical (never redirects).
    for (const loc of locs) {
      expect(canonicalRedirect(new Request(loc)), loc).toBeNull();
    }
    const storyLocs = locs.filter(loc => /\/story\/\d+$/.test(loc));
    expect(storyLocs).toContain(storyPermalink(ORIGIN, esId, 'es'));
    expect(storyLocs).not.toContain(storyPermalink(ORIGIN, esId, 'en'));
    expect(xml).not.toContain(`hreflang="en" href="${storyPermalink(ORIGIN, esId, 'en')}"`);
    expect(storyLocs).toContain(storyPermalink(ORIGIN, bothId, 'es'));
    expect(storyLocs).toContain(storyPermalink(ORIGIN, bothId, 'en'));
    expect(storyLocs).toContain(storyPermalink(ORIGIN, enId, 'en'));
    expect(storyLocs).not.toContain(storyPermalink(ORIGIN, staleId, 'en'));
    const home = locs.filter(loc => loc === `${ORIGIN}/` || loc === `${ORIGIN}/en`);
    expect(home).toEqual([`${ORIGIN}/`, `${ORIGIN}/en`]);
    expect(xml).toContain(`<xhtml:link rel="alternate" hreflang="x-default" href="${ORIGIN}/"/>`);
    expect(xml).toContain(`<loc>${ORIGIN}/en/signup</loc>`);

    const fallback = await discovery(new Request(`${ORIGIN}/sitemap.xml`))!.text();
    expect(XMLValidator.validate(fallback)).toBe(true);
    expect(fallback).not.toMatch(/(\?|&|amp;)lang=/);
    expect(fallback).toContain('<xhtml:link rel="alternate" hreflang="en"');
    expect(fallback).toContain(`${ORIGIN}/en/signup`);
    expect(fallback).not.toContain('/story/');
    const staticLocs = locs.filter(loc => !/\/story\/\d+$/.test(loc));
    const fallbackLocs = [...fallback.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]!);
    expect(fallbackLocs).toEqual(staticLocs);

    const robots = await discovery(new Request(`${ORIGIN}/robots.txt`))!.text();
    expect(robots).toBe(`User-agent: *\nAllow: /\nDisallow: /internal/\n\nSitemap: ${ORIGIN}/sitemap.xml\n`);
    for (const path of ['/search', '/stats', '/hall', '/alerts', '/archive']) expect(robots).not.toContain(path);
    expect(SITEMAP_LIMIT).toBe(500);
  });
});
