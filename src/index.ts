import {invitationEventRoute,invitationCounts} from './invitation-events';
import {lighterRoute,read as readLighter,readForItems} from './lighter';
import {lighterFeedbackRoute,readLighterFeedback} from './lighter-feedback';
import {attachStoryIds, lighterCacheReadable, readLighterLedger, readLighterQueue, readySnapshot, type LighterView} from './lighter-stats';
import {sampleQueue,queueHistory} from './stats';
import {clicksBySource} from './source-compare';
import {attachThemeStoryIds, buildRecurringThemes, type ThemeReport} from './recurring-themes';
import { searchArticles } from './search';
import { clickRoute, topClicked, cleanupClicks, hallOfFame, cumulativeTop, totalClicks, type ClickEnv } from './trending';
import { refreshWebAnalytics, webAnalyticsSnapshot } from './analytics';
import { syndicationRoute, storyLookup } from './syndication';
import { alertsRoute, alertsActiveRoute } from './alerts-http';
import { runAlertSweep, confirmedAlertAccountCounts, type AlertEnv } from './alerts';
import { suggestionsRoute } from './suggestions-http';
import { flushSuggestionOutbox, type SuggestionEnv } from './suggestions';
import { adminSuggestionsRoute } from './admin-suggestions-http';
import { flushAdminOutbox } from './admin-suggestions';
import { turnstileRenderConfigured } from './turnstile';
import { digestRoute } from './digest-http';
import { eligibleDigestCutoff, runDigest, configured as digestConfigured } from './digest';
import renderer, { noticeText, detailText } from './render';
import { faviconRoute } from './favicon';
import { fontRoute } from './font';
import { currentItem } from './current-item';
import { serveArchiveImage, archiveImages } from './archive';
import { discovery } from './discovery';
import { refresh, type Env, type FeedState } from './ingest';
import type { Item } from './parse';
import { needsTranslation, parseLocalePath, storyIdFromPath, type Translation } from './i18n';
import { canonicalRedirect } from './seo';
/** Serves a Cache-API stored page without the platform's browser-TTL stamp: the dev.pr zone applies
 * browser_cache_ttl=14400 to stored-hit headers (observed live: hits served `max-age=14400` while
 * origin says 60), and one such response lets a visitor's browser hold a stale render for hours.
 * Every HTML response this worker emits — origin or cache hit — must carry the origin freshness. */
export function serveBounded(cached: Response): Response {
 const headers=new Headers(cached.headers);
 headers.set('Cache-Control','public, max-age=60');
 headers.delete('content-length');
 return new Response(cached.body,{status:cached.status,headers});
}
export default {
 async scheduled(event: ScheduledController, env: Env): Promise<void> {
  if(event.cron==='30 10 * * *') {await runDigest(env,event.scheduledTime);return;}
  await refresh(env);
  // Satire is POST /api/lighter only. This job must not spend the daily model cap.
  await sampleQueue(env).catch(()=>{});
  await cleanupClicks(env).catch(()=>{});
  // Bounded Web Analytics refresh: at most one GraphQL read per TTL, only when stale.
  await refreshWebAnalytics(env).catch(()=>{});
  // Keyword alerts: match against the just-refreshed articles, batch and send, bounded.
  await runAlertSweep(env as unknown as AlertEnv,event.scheduledTime).catch(()=>{});
  // Source suggestions: deliver queued confirmation-notice mail, bounded.
  await flushSuggestionOutbox(env as unknown as SuggestionEnv,event.scheduledTime).catch(()=>{});
  // Owner-only admin dashboard: deliver queued magic-link mail, bounded.
  await flushAdminOutbox(env as unknown as SuggestionEnv,event.scheduledTime).catch(()=>{});
  const now=event.scheduledTime;
  const cutoff=eligibleDigestCutoff(now);
  // Continue bounded batches and retry transient sends using the same daily snapshot.
  if(now>=cutoff && now<cutoff+23*3600000)await runDigest(env,cutoff);
 },
 async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  try {
  const invitationEvent=await invitationEventRoute(request,env);if(invitationEvent)return invitationEvent;
  // Boolean-only alert-account status for the reading-page invitation: no-store, never cached,
  // and the only account-derived byte it can answer is {active:true|false}.
  const alertsActive=env.DB?await alertsActiveRoute(request,env as unknown as AlertEnv):undefined;
  if(alertsActive)return alertsActive;
  // Owner-only /admin dashboard for those suggestions: unlisted from every public page,
  // session-gated, no-store, no-index; undefined for every other path.
  const admin=env.DB?await adminSuggestionsRoute(request,env as unknown as SuggestionEnv):undefined;
  if(admin)return admin;
  const digest=await digestRoute(request,env);
  if(digest)return digest;
  // Public signup needs server-side Turnstile (secret + site key + hostname allowlist);
  // missing any piece pauses the UI truthfully — never an unprotected public email form.
  const alertsData=turnstileRenderConfigured(env)?{available:true,siteKey:env.TURNSTILE_SITE_KEY}:{available:false};
  const syndication=env.DB?await syndicationRoute(request,env):undefined;
  if(syndication)return syndication;
  const metadata = discovery(request);
  if(metadata) return metadata;
  const url=new URL(request.url);
  // Canonical URLs: one edition per path (/en/... for English), no trailing slash, /story/<id>.
  // Legacy ?lang=, ?english= and /story?id= links 301 (or 302 for stray english flags) here.
  // Technical, private and token routes are exempt inside canonicalRedirect().
  const redir=canonicalRedirect(request);
  if(redir)return new Response(null,{status:redir.status,headers:{Location:redir.location}});
  // Keyword alerts and source suggestions (including /en/ variants) run after the canonical redirect.
  const alerts=env.DB?await alertsRoute(request,env as unknown as AlertEnv):undefined;
  if(alerts)return alerts;
  // Bilingual /sugerir + /suggest routes for news-site and influencer suggestions: the same
  // no-store, no-index, no-referrer headers as the alerts pages; undefined for non-suggestions paths.
  const suggestions=env.DB?await suggestionsRoute(request,env as unknown as SuggestionEnv):undefined;
  if(suggestions)return suggestions;
  const {lang,path}=parseLocalePath(url.pathname);
  // Freshness payload for the in-page live refresh: browsers are allowed to cache rendered HTML
  // briefly, so the visible banner/queue numbers are re-fetched with cache:'reload' on every view.
  // Counts use the same unified needsTranslation definition and the same 14-day window as /stats.
  if(url.pathname==='/api/live') {
   if(!env.DB||(request.method!=='GET'&&request.method!=='HEAD'))return new Response('Not found',{status:404});
   try {
    const rows=await env.DB.prepare('SELECT payload,translation FROM articles WHERE published_at>=? ORDER BY published_at DESC LIMIT 10000').bind(Date.now()-14*86400000).all<{payload:string;translation:string|null}>();
    const feeds=(await env.DB.prepare('SELECT last_ok FROM feed_state').all<{last_ok:number|null}>()).results;
    const translations:Record<string,Translation>={};
    const items=rows.results.map(row=>{
     const item=currentItem(JSON.parse(row.payload) as Item);
     if(row.translation)try{translations[item.url]=JSON.parse(row.translation) as Translation;}catch{/* Counts as awaiting translation. */}
     return item;
    });
    const pending=items.filter(i=>needsTranslation(i,translations));
    const cached=pending.filter(i=>translations[i.url]).length;
    const none=pending.length-cached;
    const payload={asOf:Date.now(),lastOk:feeds.some(f=>f.last_ok)?Math.max(0,...feeds.map(f=>f.last_ok??0)):0,pending:pending.length,none,invalid:cached,notice:{es:noticeText('es',feeds,pending.length),en:noticeText('en',feeds,pending.length)},detail:{es:detailText('es',none,cached),en:detailText('en',none,cached)}};
    return new Response(request.method==='HEAD'?null:JSON.stringify(payload),{headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});
   } catch(error) {
    console.error('live_error',String(error));
    return new Response('{"error":"unavailable"}',{status:503,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Retry-After':'30'}});
   }
  }
  // Site icon routes before the renderer: they work with or without D1, like /fallback.svg.
  const icon=faviconRoute(request);
  if(icon)return icon;
  // Display font for the front end: static, so it never waits on D1 or the page cache.
  const font=fontRoute(request);
  if(font)return font;
  if(url.pathname==='/fallback.svg')return new Response(request.method==='HEAD'?null:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><rect width="640" height="360" fill="#e8eee6"/><g fill="none" stroke="#68736c" stroke-width="7"><rect x="234" y="90" width="172" height="180" rx="8"/><path d="M260 125h120M260 155h120M260 185h50M330 185h50M260 215h50M330 215h50M260 245h120"/></g></svg>`,{headers:{'Content-Type':'image/svg+xml','Cache-Control':'public, max-age=86400'}});
  if(url.pathname.startsWith('/archive/images/')) return serveArchiveImage(request,env);
  if(url.pathname==='/internal/refresh'||url.pathname==='/internal/archive') {
   if(request.method!=='POST'||!env.REFRESH_TOKEN||request.headers.get('Authorization')!==`Bearer ${env.REFRESH_TOKEN}`) return new Response('Not found',{status:404});
   return Response.json(url.pathname==='/internal/archive'?await archiveImages(env):await refresh(env));
  }
  if(!env.DB) return renderer.fetch(request,undefined,digestConfigured(env));
  const satire=await lighterRoute(request,env);
  if(satire)return satire;
  // Anonymous satire votes: POST only, no AI, no generation-budget use, no GET writes.
  const feedback=await lighterFeedbackRoute(request,env);
  if(feedback)return feedback;
  const click=await clickRoute(request,env);
  if(click)return click;
  if(path==='/search') {
   const result=await searchArticles(env,{range:url.searchParams.get('range')==='recent'?'recent':'all',q:url.searchParams.get('q')??'',source:url.searchParams.get('source')??'',english:lang==='en',page:Number(url.searchParams.get('page')??1)});
   return renderer.fetch(request,{alerts:alertsData,items:result.items,translations:result.translations,feeds:[],search:result,contactEmail:env.CONTACT_EMAIL},digestConfigured(env));
  }
  if(path==='/story'||path.startsWith('/story/')) {
   const storyId=storyIdFromPath(path);
   const story=storyId?await storyLookup(env,storyId):null;
   // Saved satire state for this one story only. readForItems() swallows a missing cache.
   const lighter=story?await readForItems(env,[story.item]):{};
   const storyIds:Record<string,number>={};
   if(story&&storyId)storyIds[story.item.url]=Number(storyId);
   return renderer.fetch(request,{alerts:alertsData,items:story?[story.item]:[],translations:story?.translation?{[story.item.url]:story.translation}:{},feeds:[],story:true,lighter,storyIds,contactEmail:env.CONTACT_EMAIL},digestConfigured(env));
  }
  if(path==='/archive') {
   const date=url.searchParams.get('date')??'';
   const before=Number(url.searchParams.get('before')??Number.MAX_SAFE_INTEGER);
   if((date && (!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))))||!Number.isSafeInteger(before)||before<1)return new Response('Invalid archive filter',{status:400});
   const windowStart=Date.now()-14*86400000;
   const requestedStart=date?Date.parse(date+'T00:00:00-04:00'):windowStart;
   const start=Math.max(windowStart,requestedStart);
   const end=date?requestedStart+86400000:Number.MAX_SAFE_INTEGER;
   const result=await env.DB.prepare(`SELECT r.id,r.url,r.payload,r.translation,r.captured_at,r.image_url,i.object_key,i.error,i.attempts
    FROM archive_revisions r LEFT JOIN archive_images i ON i.url=r.image_url
    WHERE r.id<? AND r.captured_at>=? AND r.captured_at<? ORDER BY r.id DESC LIMIT 31`).bind(before,start,end).all<any>();
   const rows=result.results.slice(0,30),translations:Record<string,Translation>={};
   const items=rows.map(row=>{
    const item=JSON.parse(row.payload) as Item;
    // Key by revision as well as URL so two historic titles can each retain their translation.
    if(row.translation)translations[String(row.id)]=JSON.parse(row.translation);
    return {...item,image:row.object_key?'https://news.dev.pr/archive/'+row.object_key:''};
   });
   return renderer.fetch(request,{alerts:alertsData,items,translations,feeds:[],contactEmail:env.CONTACT_EMAIL,archive:{rows,next:result.results.length>30?rows[rows.length-1].id:null,date}},digestConfigured(env));
  }
  // Hall of fame: archived (>14 days old) articles ranked by lifetime recorded clicks.
  if(path==='/hall'&&env.DB) {
   try {
    const entries=await hallOfFame(env).catch(()=>[]);
    const historyTotals=await totalClicks(env).catch(()=>({clicks:0,startedAt:0}));
    return renderer.fetch(request,{alerts:alertsData,items:[],translations:{},feeds:[],hall:entries,totals:historyTotals,contactEmail:env.CONTACT_EMAIL},digestConfigured(env));
   } catch(error) {
    console.error('hall_error',String(error));
    return new Response('Actualizando… / Updating… Please try again shortly.',{status:503,headers:{'Retry-After':'60','Cache-Control':'no-store'}});
   }
  }
  // v41 drops v40 pages whose satire notes cannot host the anonymous vote controls
  // (missing lighter-feedback script) and whose stats page lacks the vote aggregate.
  // v40 drops v39 pages whose explainer still says "Explicar el contexto" /
  // "Explain the context" instead of "Contexto" / "Context", and that omit the
  // new glossary entries and the shortened banner.
  // v43 drops v42 pages whose news.pr card /click links still carried the broken
  // trailing-slash URL. v42 dropped v41 /fuentes pages whose blocked-outlet names were plain text
  // instead of verified-homepage links. v38 dropped v37 pages whose share/preview
  // copy said "AI joke, not news"; the
  // v39 bump itself changed the lighter failure notes and added no comment here.
  // v37 drops v36 pages that lack the keyword-alert invitation on reading routes.
  // v36 drops v35 pages whose share script cannot attach an open satire line.
  // v35 drops v34 pages that lack hreflang and canonical, and filtered pages that
  // were still indexable. v34 dropped v33 pages whose source names are not links
  // and that have no active-source chip. Compact imageless-lead rules and lighter-2
  // stay. 60s TTL still applies. This does not purge R2 or D1.
  // v53 drops v52 pages whose news.pr share-card thumbnails were center-cropped in the
  // fixed 3:2/16:9 boxes, cutting the baked-in headline text; they now render at 1200/630.
  // v52 drops v51 pages whose URLs, canonicals and hreflang alternates used ?lang=en and /story?id= instead of path-based locales (/en/...).
  // v51 drops v50 pages that showed satire buttons on fall-from-height or child-harm stories now withheld by sensitive().
  // v50 updates /fuentes and /comparar for Tu Noticia PR's HTML homepage adapter and Jay Fonseca's written-news RSS adapter on top of v49.
  // v49 drops v48 pages whose masthead and mobile nav sheet lack the /sugerir link.
  // v48 drops v47 pages whose footer and /fuentes page lack the bilingual /sugerir
  // source-suggestion link. v47 restores Vision links after operator-authorized re-enablement.
  const cache = typeof caches !== 'undefined' && request.method === 'GET' ? await caches.open('prnews-html-v53') : undefined;
  const cacheUrl = new URL(url.pathname, url.origin);
  cacheUrl.searchParams.set('lang', lang);
  for(const key of ['source','q'])if(url.searchParams.has(key))cacheUrl.searchParams.set(key,url.searchParams.get(key)!);
  cacheUrl.searchParams.set('page', url.searchParams.get('page') ?? '1');
  const cacheKey = new Request(cacheUrl);
  const cached = await cache?.match(cacheKey);
  if(cached) return serveBounded(cached);
  try {
   const rows=await env.DB.prepare('SELECT a.payload AS payload,a.translation AS translation,s.id AS story_id FROM articles a LEFT JOIN story_ids s ON s.url=a.url WHERE a.published_at>=? ORDER BY a.published_at DESC LIMIT 10000').bind(Date.now()-14*86400000).all<{payload:string;translation:string|null;story_id:number|null}>();
   const feeds=await env.DB.prepare('SELECT * FROM feed_state').all<FeedState>();
   const translations:Record<string,Translation>={};
   const storyIds:Record<string,number>={};
   const items=rows.results.map(row=>{
    const item=JSON.parse(row.payload) as Item;
    if(row.translation)try{translations[item.url]=JSON.parse(row.translation) as Translation;}catch{/* Row still renders untranslated. */}
    const id=Number(row.story_id);
    if(Number.isSafeInteger(id)&&id>0)storyIds[item.url]=id;
    return item;
   });
   const trending=path==='/'?await topClicked(env).catch(()=>[]):[];
   const history=path==='/stats'?await queueHistory(env).catch(()=>undefined):undefined;
   // Lifetime click ledger + cached Web Analytics snapshot: D1-only reads, never API calls per view.
   const totals=path==='/stats'?await totalClicks(env).catch(()=>undefined):undefined;
   const popular=path==='/stats'?await cumulativeTop(env).catch(()=>[]):[];
   const analytics=path==='/stats'?await webAnalyticsSnapshot(env).catch(()=>undefined):undefined;
   const invitationStats=path==='/stats'?await invitationCounts(env):undefined;
   const alertAccounts=path==='/stats'?await confirmedAlertAccountCounts(env):undefined;
   const sourceClicks=path==='/comparar'?await clicksBySource(env):undefined;
   const pageNow=Date.now();
   let recurringThemes:ThemeReport|undefined;
   if(path==='/comparar'){
    recurringThemes=buildRecurringThemes(items,pageNow);
    await attachThemeStoryIds(env,recurringThemes);
   }
   const lighter=path==='/'||path.startsWith('/s/')?await readLighter(env):{};
   let lighterView:LighterView|undefined;
   if(path==='/stats'){
    const cacheReadable=await lighterCacheReadable(env);
    const statsLighter=cacheReadable?await readForItems(env,items):{};
    const ready=readySnapshot(items,statsLighter,cacheReadable,false);
    if(ready.available)await attachStoryIds(env,ready.examples);
    const feedbackView=await readLighterFeedback(env);
    if(feedbackView.available)await attachStoryIds(env,[...feedbackView.top,...feedbackView.bottom]);
    lighterView={ledger:await readLighterLedger(env),queue:await readLighterQueue(env,Date.now()),ready,feedback:feedbackView};
   }
   const response = renderer.fetch(request,{lighter,lighterView,alerts:alertsData,history,items,translations,feeds:feeds.results,trending,contactEmail:env.CONTACT_EMAIL,totals,popular,analytics,alertAccounts,invitationStats,sourceClicks,now:pageNow,recurringThemes,storyIds},digestConfigured(env));
   if(response.status === 200) {
    response.headers.set('Cache-Control','public, max-age=60');
    // CDN-Cache-Control pins the edge TTL too, in case a zone Cache Rule ever overrides it.
    response.headers.set('CDN-Cache-Control','public, max-age=60');
    if(cache && ctx) ctx.waitUntil(cache.put(cacheKey,response.clone()));
   }
   return response;
  } catch(error) {
   console.error('read_error',String(error));
   return new Response('Actualizando… / Updating… Please try again shortly.',{status:503,headers:{'Retry-After':'60','Cache-Control':'no-store'}});
  }
  } catch {return new Response('Actualizando… / Updating… Please try again shortly.',{status:503,headers:{'Retry-After':'60','Cache-Control':'no-store'}});}
 }
};
