# Jay Fonseca source — breaking news only (November 29, 2026)

Jay Fonseca (`https://jayfonseca.com`, Spanish) is registered as source `jayfonseca`. Only **written breaking-news posts** are ingested. Podcasts, YouTube videos and channel/membership/merch promotions are excluded. Code: `src/jayfonseca.ts` (registry, URL normalizer, filter, parser), wired into `src/sources.ts`, `src/ingest.ts`, `src/brand.ts`, `src/source-compare.ts` and the `/fuentes` label in `src/render.ts`.

## Live evidence (2026-11-29, `User-Agent: news.dev.pr/1.0 (+https://news.dev.pr/about)`)

| Check | Result |
| --- | --- |
| Platform | Headless WordPress. The public site `jayfonseca.com` is a front end; the CMS and RSS live on `api.jayfonseca.com` (`Link: <https://api.jayfonseca.com/wp-json/>; rel="https://api.w.org/"`). |
| Feed | `https://api.jayfonseca.com/feed/` — HTTP 200 `application/rss+xml`, ETag and Last-Modified present, 10 items. |
| robots.txt | `User-agent: *`, `Disallow: /*?`, `Crawl-delay: 3`. The feed path is allowed; **no query string is ever sent** to `api.jayfonseca.com` (so no `?feed=rss2`, `?paged=`, or cache-busting parameters), and the existing 15-minute shared schedule is far slower than the crawl delay. |
| Feed content (weekend batch) | All 10 items of `/feed/` were YouTube video posts: empty `<description>`, a `wp-block-embed-youtube` iframe as the only `content:encoded`, category `Noticias con Calle`. |
| Written posts | Written breaking news from the same WordPress feed generator, captured from `https://api.jayfonseca.com/tag/luma/feed/` (10 items): 95–150 character `<description>`, 2–4.5 KB of paragraph prose in `content:encoded`, gallery images, also category `Noticias con Calle`. |
| Canonical URLs | Feed links are `https://api.jayfonseca.com/<slug>/`. The public article is `https://jayfonseca.com/<slug>` (HTTP 200). `https://jayfonseca.com/<slug>/` with a trailing slash returns **308** to the slash-free form. |

Fixtures: `test/fixtures/jayfonseca_feed.xml` (video-only weekend batch → zero kept items) and `test/fixtures/jayfonseca_written.xml` (ten written posts), each with its `.headers` file.

## Why `Noticias con Calle` cannot filter alone

`Noticias con Calle` is the site's news brand. Both the written breaking-news posts and the daily video/podcast show carry that category, so excluding it would drop all the news and keeping it would keep all the video. Only the other show categories are excluded; the written/video split is decided from the post content.

## Filter (`isJayFonsecaBreakingNews`)

A post is kept only if **all** of these hold (text is lowercased and accent-folded before matching):

1. Its link normalizes (below) and it has no audio enclosure.
2. No category is a show/podcast category: `podcasts`, `podcast`, `recursos humanos con calle`, `economia con calle`, `abogados con calle`, `mascotas con calle`, `empresarismo con calle`, `cannabis 101`, `catedra extendida`, `la dieta empieza el lunes`, `el arte de la guerra`, `el nuevo orden mundial`.
3. The title is not a daily roundup: `/^(?:vea\s+aqui\s+el\s+resumen\s+de\s+)?(?:las\s+)?noticias\s+con\s+calle\s+del?\b/`.
4. The markup has no podcast/audio embed: `spotify.com`, `podcasts.apple.com`, `anchor.fm`, `buzzsprout.com`, `megaphone.fm`, `simplecast.com`, `wp-block-embed-spotify`, `wp-block-audio`, `<audio>`.
5. A YouTube/video embed (`wp-block-embed-youtube`, `is-provider-youtube`, `youtube.com/embed/`, `youtube-nocookie.com/embed/`, `youtu.be/`, `facebook.com/plugins/video`, `wp-block-embed-facebook`, `tiktok.com/embed`, `player.vimeo.com`) is allowed only when the post also has an excerpt **and** at least 250 characters of plain prose. A written article that embeds its video is kept; a video post with a caption is not.
6. No Jay Fonseca channel/membership/merch/episode promotion appears in the title or the plain excerpt/body (join/subscribe to the Cátedra, channel, YouTube or Patreon; premium channel; `youtube/catedraextendida`; `los datos con jay fonseca`; ticket or merch raffles; new episode / listen to the podcast / Spotify and Apple Podcasts).
7. There is real prose: a 20+ character excerpt or 80+ characters of body text.

News that merely mentions YouTube or a podcast in its text is kept: only embeds and the promotion phrases above count.

## URL normalization (`normalizeJayFonsecaUrl`)

Only `http(s)` links on `api.jayfonseca.com`, `jayfonseca.com` or `www.jayfonseca.com` are accepted; credentials, explicit ports and any other host are rejected. Entities are decoded once (`{ isAttributeValue: true }`), tracking parameters (`utm_*`, `fbclid`) are stripped, and the path is rewritten directly onto `https://jayfonseca.com` without a trailing slash (`canonical()` in `src/parse.ts` also strips it for those two public hosts). The root, `/briefing/<slug>` links (which 404 on `jayfonseca.com`), the daily episode slug prefix `/podcast-las-noticias-con-calle*`, and the show, taxonomy and commerce sections (`/briefing/`, `/podcast/`, `/podcasts/`, `/categoria/`, `/category/`, `/author/`, `/tag/`, `/tema/`, `/tienda`, `/habla-con-jay`, `/suscribirse`) are rejected.

## Images

The first usable image is taken from `media:content`, `media:thumbnail`, an image `enclosure`, then a linear `<img` attribute scan of the excerpt and body (bounded per document and tag count). Only genuine `src=` attributes are read (`data-src=` lazy attributes are ignored), and any `<img` carrying class `wp-smiley` is skipped regardless of host. WordPress emoji glyphs (`https://s.w.org/images/core/emoji/...`) are also treated as placeholders in `publisherPlaceholder()`, so a story with only emoji gets no image rather than a 72×72 glyph. Excerpts are capped at 300 characters like every source; no full article text is stored.

## Zero-item scans are healthy

The ingest empty-feed check uses the **raw** item count (`total`, every item with a link and title) for this source. A video-only batch parses to `total > 0` and zero kept items, so `feed_state` records `status=200`, `error=NULL`, `item_count=0` and the source shows as available. A feed with no items at all (`Feed contained no usable articles`) or a non-RSS document (`Invalid feed: jayfonseca`) is still an outage, as for every other source.

## Presentation and comparison

Spanish default language (per-article Spanish detection shares the Spanish→English queue); mark `JF`, hue 342; `/fuentes` shows `RSS · solo noticias escritas` / `RSS · written news only`; `/comparar` registration date 2026-11-29 with bilingual coverage text. The registry entry keeps `files: []` (like the diaspora outlets), so `scripts/seed.ts` does not add it to the XML snapshot. HTML cache key bumped to `prnews-html-v48`.

Validation: unit tests in `test/jayfonseca.test.ts` (real fixtures, filter cases, URL rewriting and single-pass entity decoding, emoji/`wp-smiley`/`data-src` images, malformed/empty feeds, SQLite-backed `refresh()` for both a video-only scan and written ingestion with the translation queue, `/fuentes`, `/comparar`), plus updated counts in `test/additional-sources.test.ts` and `test/ingest.test.ts`. When host `npm`/`npx` symlinks are unavailable, run via `deno run -A scripts/seed.ts`, `deno run -A node_modules/.bin/tsc --noEmit`, `deno run -A node_modules/.bin/wrangler deploy --dry-run --outdir dist`, and `deno run -A node_modules/.bin/vitest run`. No migration or production data change.
