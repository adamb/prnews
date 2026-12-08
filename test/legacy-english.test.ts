import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import worker from '../src/index';
import { canonicalRedirect } from '../src/seo';
import type { Env } from '../src/ingest';

/** Legacy ?english=1, ?lang=..., /story?id=N and trailing-slash URLs must canonicalize in one
 * hop before any storage read, while keeping technical, token and admin routes untouched. */
const fetchPage = (url: string, init?: RequestInit, env: Env = {} as never) =>
 worker.fetch(new Request(`https://news.dev.pr${url}`, init), env);

it('redirects retired english=1, legacy ?lang=, /story?id= and trailing-slash URLs in one hop', async () => {
 const cases: [string, 301 | 302, string][] = [
  ['/story?id=123', 301, '/story/123'],
  ['/story?id=123&lang=en', 301, '/en/story/123'],
  ['/story?id=123&satire=1&lang=en', 301, '/en/story/123?satire=1'],
  ['/?lang=es', 301, '/'],
  ['/?lang=en', 301, '/en'],
  ['/en/', 301, '/en'],
  ['/en?lang=es', 301, '/'],
  ['/about/', 301, '/about'],
  ['/s/politica/?source=noticel&lang=en', 301, '/en/s/politica?source=noticel'],
  ['/?english=1&source=endi', 301, '/en?source=endi'],
  ['/?english=1', 301, '/en'],
  ['/search?english=1&lang=es&q=luma&source=endi&page=2', 301, '/en/search?q=luma&source=endi&page=2'],
  ['/s/politica?english=1&page=3', 301, '/en/s/politica?page=3'],
  ['/archive?english=1&date=2026-11-14', 301, '/en/archive?date=2026-11-14'],
  ['/en/about?english=0', 302, '/en/about'],
  ['/about?english=0&lang=en', 301, '/en/about'],
 ];
 for (const [from, status, to] of cases) {
  const r = await fetchPage(from, { redirect: 'manual' });
  expect(r.status, from).toBe(status);
  expect(r.headers.get('Location'), from).toBe(to);
  // One-hop guarantee: the redirect target must itself never redirect again.
  expect(canonicalRedirect(new Request(`https://news.dev.pr${to}`)), `chain after ${from} -> ${to}`).toBeNull();
 }
 // HEAD mirrors GET redirect status and Location without a body.
 for (const [from, status, to] of [
  ['/?english=1', 301, '/en'],
  ['/story?id=123&lang=en', 301, '/en/story/123'],
  ['/en/about?english=0', 302, '/en/about'],
 ] as const) {
  const head = await fetchPage(from, { method: 'HEAD', redirect: 'manual' });
  expect(head.status, from).toBe(status);
  expect(head.headers.get('Location'), from).toBe(to);
  expect(await head.text()).toBe('');
 }
});

it('drops stray non-1 english flags without rewriting the language', async () => {
 const r = await fetchPage('/en/about?english=0', { redirect: 'manual' });
 expect(r.status).toBe(302);
 expect(r.headers.get('Location')).toBe('/en/about');
 const es = await fetchPage('/about?english=0', { redirect: 'manual' });
 expect(es.status).toBe(302);
 expect(es.headers.get('Location')).toBe('/about');
});

it('leaves canonical requests, POST, open-redirect paths, and exempt routes non-redirecting', async () => {
 const plain = await fetchPage('/');
 expect(plain.status).toBe(200);
 expect(plain.headers.get('Location')).toBeNull();
 const search = await fetchPage('/search?q=luma');
 expect(search.status).toBe(200);
 expect(await search.text()).not.toContain('name="english"');
 // GET/HEAD-only canonicalization: POST is never redirected.
 const post = await fetchPage('/?english=1', { method: 'POST', redirect: 'manual' });
 expect(post.status).toBe(405);
 expect(post.headers.get('Location')).toBeNull();
 expect(canonicalRedirect(new Request('https://news.dev.pr/story?id=123', { method: 'POST' }))).toBeNull();
 // Open-redirect guard: double-slash paths never produce a redirect.
 expect(canonicalRedirect(new Request('https://news.dev.pr//evil.com/'))).toBeNull();
 expect(canonicalRedirect(new Request('https://news.dev.pr//evil.com/?lang=en'))).toBeNull();
 const dbl = await fetchPage('//evil.com/', { redirect: 'manual' });
 expect(dbl.headers.get('Location')).toBeNull();
 // Technical, token, and admin routes are exempt from canonical redirects.
 const exempt = [
  '/click?id=1',
  '/api/live?lang=en',
  '/api/live?english=1',
  '/alerts/confirm?token=abc&lang=en',
  '/sugerir/confirm?token=abc&lang=en',
  '/admin?lang=en',
 ];
 for (const path of exempt) {
  expect(canonicalRedirect(new Request(`https://news.dev.pr${path}`)), path).toBeNull();
 }
 // End-to-end through worker.fetch with a real in-memory D1 DB: none of the exempt routes 301/302-canonicalize.
 const sql = new DatabaseSync(':memory:');
 for (const m of ['0001_live.sql', '0003_search_clicks.sql', '0009_alerts.sql', '0019_source_suggestions.sql']) {
  sql.exec(readFileSync(`migrations/${m}`, 'utf8'));
 }
 const DB = {
  prepare(text: string) {
   let args: unknown[] = [];
   return {
    bind(...v: unknown[]) { args = v; return this; },
    async first() { return sql.prepare(text).get(...(args as never[])) ?? null; },
    async all() { return { results: sql.prepare(text).all(...(args as never[])) }; },
    async run() { return { meta: { changes: Number(sql.prepare(text).run(...(args as never[])).changes) } }; },
   };
  },
  async batch(s: Array<{ run: () => Promise<unknown> }>) { return Promise.all(s.map(x => x.run())); },
 } as unknown as D1Database;
 const env = { DB } as unknown as Env;
 for (const path of ['/api/live?lang=en', '/alerts/confirm?token=abc&lang=en', '/sugerir/confirm?token=abc&lang=en', '/admin?lang=en']) {
  const res = await fetchPage(path, { redirect: 'manual' }, env);
  expect([301, 302], path).not.toContain(res.status);
 }
 // /click?id=1 without a matching story returns 404 (not a locale redirect).
 const clickMiss = await fetchPage('/click?id=1', { redirect: 'manual' }, env);
 expect(clickMiss.status).toBe(404);
});

it('renders the Spanish and English homepages without the checkbox and keeps the header toggle as the only language control', async () => {
 const spanish = await fetchPage('/').then(r => r.text());
 expect(spanish).not.toContain('Solo en inglés'); expect(spanish).not.toContain('name="english"');
 expect(spanish).toContain('aria-label="Idioma"'); expect(spanish).toContain('>Español</a>'); expect(spanish).toContain('>English</a>');
 expect(spanish).toContain('href="/en" lang="en" hreflang="en"');
 const english = await fetchPage('/en').then(r => r.text());
 expect(english).toContain('<html lang="en">'); expect(english).not.toContain('name="english"');
 expect(english).not.toContain('?english');
 expect(english).toContain('href="/" lang="es" hreflang="es"');
});
