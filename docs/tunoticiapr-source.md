# Tu Noticia PR source verification — November 29, 2026

Live HTTPS checks from the implementation host with the production User-Agent `news.dev.pr/1.0 (+https://news.dev.pr/about)`; bodies were inspected, not just status codes.

| Check | Evidence | Decision |
| --- | --- | --- |
| https://www.tunoticiapr.com/robots.txt | `User-agent: *` allows `/` and disallows only `/cms/`; no crawler-specific rule covers the homepage | The homepage is allowed. No CMS path is requested. |
| https://www.tunoticiapr.com/rss.xml | 200 `text/xml`, channel “APP Tu Noticia PR” with exactly one static item (`/anuncios/987130198`, empty `pubDate`) announcing the mobile app | Not a news feed. Not used. |
| https://www.tunoticiapr.com/sitemap.xml | 200 sitemap index listing 19 child sitemaps (`policiacas.xml`, `noticias-locales.xml`, `Gobierno-y-Politica.xml`, `Salud.xml`, etc.); all 19 returned HTTP 500 with an empty body | Not usable. Not used. |
| https://www.tunoticiapr.com/ | 200 HTML, 48 `<article>` cards: 6 tunoticiapr.com stories and 42 videos on tunoticiatv.com. Each card carries a link, thumbnail, Spanish timestamp and headline | Bounded homepage adapter (`src/tunoticiapr.ts`). Fixture: `test/fixtures/tunoticiapr.html` (publisher email redacted) plus `.headers`. |
| https://www.tunoticiatv.com/video/\<id\> | 200 with the headline in `<title>`. The same URL with a trailing slash answers “Page Not Found”; the slug after the id is optional | Canonical video URL is `/video/<id>` with no trailing slash. |

## Adapter

- One endpoint, `https://www.tunoticiapr.com/`, polled on the shared 15-minute schedule with the shared conditional-request, retry and quarantine behaviour. Category pages are deliberately not mixed in: two endpoints would give the same URL different excerpts on alternate scans and discard its cached English translation.
- `src/tunoticiapr.ts` scans `<article>` blocks linearly with explicit size and card bounds (`1 MB` max HTML, `200` max cards, `16 KB` max card) so hostile or malformed markup cannot cause quadratic backtracking. Each card is unwrapped from its lazy-load HTML comment, then parsed for link, `.titulo` headline (decoded for `&colon;`, `&excl;`, `&dollar;`, `&commat;`, etc. without rewriting publisher text — including card 9's publisher-emitted `LosÃÃ‚Ângeles` mojibake), optional `.info` excerpt (capped at 300 chars, empty when absent), first non-placeholder `<img>` (`src=` only, never `data-src=`), and `.fechahora` timestamp.
- The card's opening `<a>` tag is isolated before reading `href` because the publisher writes headlines straight into the attribute, leaving bare `"` characters inside values (e.g. `Llevana"Mamut"directito`). The attribute is HTML-decoded exactly once (`he.decode(..., { isAttributeValue: true })`).
- Only story links are accepted: `tunoticiatv.com/video/<digits>` and `tunoticiapr.com/<section>/<digits>[--slug]`. `/anuncios/` promotions, robots-disallowed `/cms/` paths, category/term pages, social links, credentials, non-default ports, and third-party hosts are rejected. Hosts and protocols normalize to `https://www.tunoticiapr.com` / `https://www.tunoticiatv.com`, trailing slashes are stripped, and cards are deduplicated within a scan by both canonical URL and stable story ID (`tv:<id>` / `pr:<id>`).
- Timestamps such as `Noviembre 29,2026 / 7:43pm` are Atlantic Standard Time (UTC-4 all year in Puerto Rico). All twelve Spanish months, `setiembre`, accents/case and optional spaces are accepted; impossible calendar days and clocks are rejected. A future, missing, invalid or more-than-five-times-repeated stamp is recorded as observed at the scan time, exactly like `parseFeed`.
- Stub, default-card and logo images (`/img2020/img.png`, `/img/notm.png`, `/img2020/logo_tunoticiapr.png`) are treated as publisher placeholders (`publisherPlaceholder`).
- Sections come from the shared classifier (`src/sections.ts`). Path words `noticias-policiacas`, `gobierno-y-politica`, `noticias-internacionales`, `finanzas`, and `el-tiempo` were added as shared URL rules (other outlets whose article paths contain `/el-tiempo/` also map to `clima` both at ingest and in `currentItem`); videos fall through to headline keywords.
- Spanish is the source default (not in `englishSourceIds`): rows join the shared Spanish→English translation queue, and an empty excerpt translates as title-only (LLM replies that omit `summary` for an empty excerpt are accepted alongside `summary: ""`).
- A page with no valid card (or exceeding bounds) returns `[]`, so `scanFeed` records “Feed contained no usable articles” instead of an empty success.
- `files` is empty (as for the diaspora sources) so the XML-only seed script and feed fixture tests never run `parseFeed` on HTML.

## Scope and privacy

Only card metadata already shown on the public homepage is stored. Article and video pages are never fetched for their bodies, no full text is copied, and click-through goes to the publisher. Image enrichment, archiving, quarantine, excerpt limits, translation and privacy protections are unchanged. `/fuentes` labels the source “Public homepage (HTML)” instead of RSS and `/comparar` records its registration day (2026-11-29, AST) with an explicit coverage note. If the publisher later ships a working RSS or sitemap, replace the adapter rather than combining endpoints.

Validation: `deno run -A scripts/seed.ts`, `deno run -A node_modules/.bin/vitest run`, `deno run -A node_modules/.bin/tsc --noEmit`, and `deno run -A node_modules/.bin/wrangler deploy --dry-run --outdir dist` (run with `deno` against the repo's exact `node_modules` because `~/.local/bin/npm` is a broken symlink on this host). No migration, deployment or production data change.
