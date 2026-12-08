import { parseLocalePath, translated, type Translation } from './i18n';
import type { Item } from './parse';
import { sections } from './sections';
import { isEnglishItem } from './sources';

export const PUBLIC_ORIGIN = 'https://news.dev.pr';

/** Pages that exist in both editions. Locales are path-based: Spanish is the default (no prefix), English lives under /en. */
export const BILINGUAL_PATHS = [
  '/',
  ...sections.map(([slug]) => `/s/${slug}`),
  '/fuentes',
  '/about',
  '/archive',
  '/signup',
  '/comparar',
] as const;

export const NOINDEX_FOLLOW = '<meta name="robots" content="noindex,follow">';

export function isBilingualPath(path: string): boolean {
  return (BILINGUAL_PATHS as readonly string[]).includes(path);
}

/**
 * True when /en/story/<id> would return 200. Matches the page: an English
 * original, or a translation the English edition can render (live row, else the
 * bundled snapshot). An untranslated Spanish story stays off the English URL.
 */
export function englishStoryAvailable(item: Item, translation: Translation | null | undefined): boolean {
  const cache: Record<string, Translation> = {};
  if (translation) cache[item.url] = translation;
  return isEnglishItem(item) || translated(item, 'en', cache).translated;
}

/** Clean pair for a static path. page>1 is kept; page 1 and other params are not. */
export function pagePair(path: string, page?: number | null): { es: string; en: string } {
  const basePath = parseLocalePath(path).path;
  const suffix = page != null && page > 1 ? '?page=' + page : '';
  return {
    es: `${PUBLIC_ORIGIN}${basePath}${suffix}`,
    en: `${PUBLIC_ORIGIN}${basePath === '/' ? '/en' : '/en' + basePath}${suffix}`,
  };
}

export function storyPair(id: number | string): { es: string; en: string } {
  const slug = encodeURIComponent(String(id));
  return { es: `${PUBLIC_ORIGIN}/story/${slug}`, en: `${PUBLIC_ORIGIN}/en/story/${slug}` };
}

export function canonicalLink(href: string, esc: (value: string) => string): string {
  return `<link rel="canonical" href="${esc(href)}">`;
}

/** es, en (when that URL returns 200), and x-default (the Spanish URL). */
export function alternateLinks(es: string, en: string | null, esc: (value: string) => string, kind: 'html' | 'xml'): string {
  const tag = kind === 'html' ? 'link' : 'xhtml:link';
  const close = kind === 'html' ? '>' : '/>';
  const one = (lang: string, href: string) => `<${tag} rel="alternate" hreflang="${lang}" href="${esc(href)}"${close}`;
  return one('es', es) + (en ? one('en', en) : '') + one('x-default', es);
}

const REDIRECT_EXEMPT_EXACT = new Set([
  '/click', '/robots.txt', '/sitemap.xml', '/feed', '/rss.xml', '/feed.xml', '/favicon.ico', '/favicon.svg',
  '/apple-touch-icon.png', '/fallback.svg', '/admin',
  '/alerts/confirm', '/alerts/in', '/alerts/m', '/alerts/out', '/alerts/signup', '/alerts/signin', '/alerts/watcher',
  '/alerts/pauseall', '/alerts/unsubscribeall',
  '/en/alerts/confirm', '/en/alerts/in', '/en/alerts/m', '/en/alerts/out', '/en/alerts/signup', '/en/alerts/signin',
  '/en/alerts/watcher', '/en/alerts/pauseall', '/en/alerts/unsubscribeall',
  '/sugerir/confirm', '/suggest/confirm', '/en/sugerir/confirm', '/en/suggest/confirm',
]);
const REDIRECT_EXEMPT_PREFIXES = ['/api/', '/internal/', '/archive/images/', '/fonts/', '/digest/', '/admin/'];
const LEGACY_PAGE_PATHS = ['/', '/search', '/story', '/archive', '/hall', '/stats', '/comparar', '/fuentes', '/about', '/signup'];

/**
 * One-hop canonicalization of public page URLs (GET/HEAD only): drops trailing slashes, moves the
 * legacy ?lang=/?english=1 edition switches onto the path (/en/...), and rewrites /story?id=N to
 * /story/N. Returns null when the URL is already canonical or is a technical/private/token route.
 */
export function canonicalRedirect(request: Request): { status: 301 | 302; location: string } | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const url = new URL(request.url);
  if (url.pathname.startsWith('//')) return null;
  if (REDIRECT_EXEMPT_EXACT.has(url.pathname) || REDIRECT_EXEMPT_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) return null;
  const cleanPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') || '/' : url.pathname;
  const trailingSlash = cleanPath !== url.pathname;
  const { lang: pathLang, path: initialBase } = parseLocalePath(cleanPath);
  const params = new URLSearchParams(url.search);
  const isPagePath = LEGACY_PAGE_PATHS.includes(initialBase) || initialBase.startsWith('/s/') || /^\/story\/[1-9]\d{0,8}$/.test(initialBase);
  const hadEnglish = isPagePath && params.has('english');
  const englishOne = isPagePath && params.get('english') === '1';
  if (hadEnglish) params.delete('english');
  const langParam = params.get('lang');
  const hadLangEs = langParam === 'es';
  const hadLangEn = langParam === 'en';
  if (hadLangEs || hadLangEn) params.delete('lang');
  let targetLang = pathLang;
  if (hadLangEn) targetLang = 'en';
  else if (hadLangEs) targetLang = 'es';
  if (englishOne) targetLang = 'en';
  let basePath = initialBase;
  let storyRewrite = false;
  if (basePath === '/story' && /^[1-9]\d{0,8}$/.test(params.get('id') ?? '')) {
    basePath = '/story/' + params.get('id')!;
    params.delete('id');
    storyRewrite = true;
  }
  if (!trailingSlash && !storyRewrite && !hadLangEs && !hadLangEn && !hadEnglish) return null;
  const targetPath = targetLang === 'en' ? (basePath === '/' ? '/en' : '/en' + basePath) : basePath;
  const query = params.toString();
  const location = query ? `${targetPath}?${query}` : targetPath;
  if (!location.startsWith('/') || location.startsWith('//') || location === url.pathname + url.search) return null;
  const status = (trailingSlash || storyRewrite || hadLangEs || hadLangEn || englishOne) ? 301 : 302;
  return { status, location };
}

/** NewsArticle structured data for a story page, safe to embed in a script element. */
export function storyJsonLd(opts: { headline: string; datePublished?: string; url: string; inLanguage: 'es-PR' | 'en'; image?: string }): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'NewsArticle',
    headline: opts.headline,
    ...(opts.datePublished ? { datePublished: opts.datePublished } : {}),
    publisher: { '@type': 'Organization', name: 'news.dev.pr', url: PUBLIC_ORIGIN },
    url: opts.url,
    inLanguage: opts.inLanguage,
    ...(opts.image ? { image: opts.image } : {}),
  };
  const json = JSON.stringify(data)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<script type="application/ld+json">${json}</script>`;
}
