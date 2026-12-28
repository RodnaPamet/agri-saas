/*
 * Agrent service worker — operator PWA.
 *
 * Responsibilities:
 *   - Installable, fast app SHELL (static-asset + navigation caching).
 *   - OFFLINE-FIRST field data: the last-viewed location / parcels /
 *     field-operation GETs are network-first with a cache fallback, so the
 *     Map / my-Tasks / Field-execute routes open with no signal.
 *   - BACKGROUND SYNC: on a 'flush-outbox' sync event, replay the
 *     IndexedDB outbox (queued field mutations) so they deliver after the
 *     app is closed, when connectivity returns. Mirrors the client policy
 *     in src/lib/offline/sync.ts.
 *   - WEB PUSH: show task-assignment / spray-window notifications and focus
 *     the right route on click.
 *
 *   - WEB SHARE TARGET (P11.5): answer the manifest's `share_target` POST
 *     on the device — stash the photo, 303 to /share. See SHARE_CACHE.
 *
 * Still conservative: non-GET requests are NEVER touched (writes are the
 * client outbox's job) except that one share-target POST, which is not a
 * write and reaches no server, and only the narrow field-data GETs are
 * cached — not arbitrary tenant data.
 *
 * Bump CACHE_VERSION to invalidate old caches on the next activate.
 */
// Bumped for the Agrent rebrand — invalidates the old `agri-v2` caches so
// installed clients re-precache the new seedling icon.svg + manifest. The
// `activate` handler below deletes every cache not prefixed with this value.
const CACHE_VERSION = 'agrent-v1';
/**
 * Content hash of THIS FILE — the only version identifier a worker has.
 *
 * `CACHE_VERSION` above is a hand-written brand literal that no build varies
 * (its own comment says so), and `BUILD_SHA` cannot reach here: it is a
 * runner-stage ENV declared after `next build`, read only by the health
 * routes, and nothing templates this file at build time.
 *
 * It MUST stay a hash of this file's own bytes and MUST NEVER be derived from
 * BUILD_SHA or any per-deploy value. New bytes in sw.js mean a new worker,
 * which means an "Update ready — refresh" prompt; a per-deploy stamp would
 * take that from the handful of commits that touch this file to EVERY deploy.
 * That is a change to how often operators are interrupted mid-queue — a policy
 * change smuggled in as instrumentation, and the opposite of what measuring
 * staleness is for.
 *
 * `tests/guards/sw-revision-stamp.test.ts` recomputes it and prints the
 * expected value on failure, so updating it is a paste.
 */
const SW_REVISION = '3a4ac324be88';
const STATIC_CACHE = `${CACHE_VERSION}-static`;
const PAGE_CACHE = `${CACHE_VERSION}-pages`;
const DATA_CACHE = `${CACHE_VERSION}-fielddata`;
// Dedicated, SEPARATE cache for the offline basemap pack (Roadmap-6 P1b).
// Kept apart from DATA_CACHE so the two eviction policies never interfere:
// field data is network-first + unbounded (last-viewed fields), the basemap
// is cache-first + LRU-with-a-byte-budget (bounded natural-earth tiles). The
// basemap is public-domain geometry, NOT tenant data.
const BASEMAP_CACHE = `${CACHE_VERSION}-basemap`;
// Byte budget for BASEMAP_CACHE. Mirrors BASEMAP_CACHE_BUDGET_BYTES in
// src/lib/offline/basemap-pack.ts (the SW can't import from src/ — kept in
// lockstep by tests/guardrails/offline-pwa-coverage.test.ts).
const BASEMAP_CACHE_BUDGET_BYTES = 24 * 1024 * 1024;
// Byte budgets for the two TENANT caches. Unlike the basemap (immutable
// public geometry), these hold the operator's own farm: DATA_CACHE keeps
// field-operation and location API responses — including Task.description
// and Task.resolution, which are Epic B encrypted at rest and cached here
// DECRYPTED — and PAGE_CACHE keeps every server-rendered tenant document
// with its rows inline. Both were UNBOUNDED: the only exit was a
// CACHE_VERSION bump plus activation, and install deliberately skips
// skipWaiting, so even that waits on operator consent.
//
// A byte cap is not a retention policy — it bounds size, not age. Ageing
// them out is the window's job (src/lib/offline/client-data-retention.ts
// deletes both buckets wholesale via caches.delete), deliberately kept OUT
// of this file: a bug here ships to phones that will not take an update
// until the operator agrees.
// Entry cap for STATIC_CACHE. A COUNT, not a byte budget, and the distinction
// is measured rather than stylistic: `basemapEntrySize` sizes an entry from
// `Content-Length`, and `deploy/Caddyfile` serves `encode gzip zstd`, which
// makes Caddy DROP that header on a compressed response. 28 of the 30 assets
// on the live login page carry no `Content-Length` at all, so they would each
// fall to that function's 8KB fallback — one real 641,667-byte chunk counts as
// 8,192. A "24MB" byte budget would therefore have been an entry cap of ~3,072
// in disguise, firing at roughly 176MB of real bytes. A worker cannot ask for
// an identity encoding either: `Accept-Encoding` is a forbidden header name.
//
// So this bounds what it can actually count. The cap has a FLOOR, and it is the
// reason for the number rather than a tidier one: eviction is oldest-by-last-put,
// so during a deploy the previous build's chunks are the ones no longer being
// requested and they age out first — a new build never evicts itself, PROVIDED
// the cap clears that build's own footprint. A full build is 569 JS+CSS files,
// so a cap below ~600 would make an operator who visits every route evict chunks
// they still need on every load, permanently, breaking their offline launches.
// 750 is the smallest round number with real headroom over that (~32%), holding
// one whole build plus part of the previous one mid-transition. If the app's
// built file count ever approaches 600, raise this with it. It exists because nothing else reclaims this cache: `activate`
// keeps any name starting with CACHE_VERSION (a hardcoded literal no build
// varies), and the window's retention sweep skips it since it holds no tenant
// data. Unbounded, every deploy's chunks accumulate forever — and storage
// pressure is what makes a phone evict the origin, which takes the outbox with
// it. See #739.
const STATIC_CACHE_MAX_ENTRIES = 750;
const DATA_CACHE_BUDGET_BYTES = 8 * 1024 * 1024;
const PAGE_CACHE_BUDGET_BYTES = 4 * 1024 * 1024;

// ── RSC payloads (Next App Router client-side navigation) ──────────────
//
// A `<Link>` navigation does NOT issue a document request. The router fetches
// the route's RSC payload instead, and 41 of the 70 tenant pages are server
// components — so offline, opening a task from My work fetched a payload that
// was not there, and Next surfaced it as the generic "Something went wrong"
// error boundary. Measured on an iPhone 2026-09-10.
//
// Kept in its OWN bucket rather than PAGE_CACHE, deliberately: the offline
// fallback below matches with `ignoreSearch` (the `_rsc` query carries a
// build/router hash), and PAGE_CACHE holds HTML documents for the same
// pathnames. A loose match across a shared bucket would hand the router an
// HTML document where it expects a flight payload — a worse failure than the
// one being fixed.
const RSC_CACHE = `${CACHE_VERSION}-rsc`;
const RSC_CACHE_BUDGET_BYTES = 4 * 1024 * 1024;

/** A Next App Router flight request, not a document navigation. */
function isRscRequest(request, url) {
    if (url.pathname.startsWith('/api/')) return false;
    return request.headers.get('RSC') === '1' || url.searchParams.has('_rsc');
}

/**
 * A `<Link>` PREFETCH, as opposed to the navigation the operator actually made.
 *
 * Next returns a PARTIAL tree for a prefetch of a dynamic route, and every
 * route under /t/<slug> is dynamic (src/app/t/[tenantSlug]/layout.tsx sets
 * `force-dynamic`). Until now the Cache API kept prefetch and navigation
 * payloads apart for us, because they differ in a header Next lists in `Vary`.
 * `ignoreVary` below deliberately gives that up — so the separation has to
 * happen here instead, or a partial prefetch payload gets served for a real
 * navigation and the route renders half-built.
 */
function isRscPrefetch(request) {
    const headers = request.headers;
    // PRESENCE, not equality. Next emits THREE values for this header —
    // node_modules/next/dist/client/components/segment-cache/cache.js:1972,
    // :1977 and :1982 set '2', '3' and '1' respectively. An `=== '1'` test
    // therefore stores the '2'/'3' payloads as if they were navigations, and
    // then skips them during eviction, which is the failure this predicate
    // exists to prevent — silently, and only once PPR-style prefetching is in
    // play.
    return (
        headers.get('Next-Router-Prefetch') !== null ||
        headers.get('Next-Router-Segment-Prefetch') !== null
    );
}

/**
 * Warm PAGE_CACHE with the DOCUMENT for a route the operator just visited.
 *
 * This exists because of a structural gap, not an edge case. PAGE_CACHE is
 * written in exactly ONE place — the navigate branch — and a navigate request
 * only happens on a FULL PAGE LOAD. In an App Router app the operator moves
 * around with <Link> and router.push, which fetch flight payloads and issue no
 * document request at all. So PAGE_CACHE stayed almost empty no matter how much
 * of the app they used: measured on an iPhone, ONE entry after repeated
 * sessions.
 *
 * That made every route one RSC miss away from a dead end. A missed flight
 * fetch makes Next fall back to a full document load (see networkFirstRsc), and
 * offline that document was never there — so the operator got "Not saved for
 * offline" for a screen they had been looking at minutes earlier. Reported on
 * 2026-09-11 for /t/<slug>/farm-tasks, a page visited online in the same
 * session.
 *
 * So: whenever we cache a flight payload, also fetch and cache the document for
 * the same route. Bounded and cheap — at most ONE extra request per route per
 * cache generation (the `match` below short-circuits every later visit), online
 * only, and the existing byte budget evicts LRU.
 */
async function warmDocumentFor(request) {
    try {
        const url = new URL(request.url);
        // The flight URL carries a cache-busting `_rsc`; the document does not.
        url.searchParams.delete('_rsc');
        const docUrl = url.toString();
        const cache = await caches.open(PAGE_CACHE);
        if (await cache.match(docUrl, { ignoreVary: true })) return; // already warm
        const res = await fetch(docUrl, { credentials: 'same-origin' });
        if (!res.ok) return;
        // A response with the redirected flag set is REFUSED by the browser for
        // a navigation, so it would be dead weight — rebuild it, exactly as the
        // navigate branch does.
        const body = res.redirected
            ? new Response(res.clone().body, {
                  status: res.status,
                  statusText: res.statusText,
                  headers: res.headers,
              })
            : res.clone();
        await cache.put(docUrl, body);
        await evictCacheOverBudget(cache, PAGE_CACHE_BUDGET_BYTES);
    } catch (err) {
        // Best-effort by design: a failed warmup must never affect the
        // navigation the operator is actually making.
        console.warn('[sw] document warmup failed', request.url, err);
    }
}

/**
 * Network-first, cache-fallback for RSC payloads.
 *
 * Offline this is the difference between a route opening and Next tearing the
 * whole page down. A rejected flight fetch is not surfaced as an error by the
 * App Router — it is treated as a signal to abandon client-side routing:
 * node_modules/next/dist/client/components/router-reducer/fetch-server-response.js
 * ends its catch block with `return originalUrl.toString()` under the comment
 * *"If fetch fails handle it like a mpa navigation"*. So throwing here does not
 * show the operator an error; it triggers a FULL DOCUMENT LOAD, which offline
 * falls into the navigate branch below. Everything this function does is in
 * service of never throwing.
 *
 * ── Why `ignoreVary` is load-bearing ──────────────────────────────────────
 * Next sets this on EVERY app-router response (base-server.js, setVaryHeader):
 *
 *     Vary: RSC, Next-Router-State-Tree, Next-Router-Prefetch,
 *           Next-Router-Segment-Prefetch
 *
 * and `Cache.match()` honours Vary unless told not to — `ignoreVary` defaults
 * to FALSE. `Next-Router-State-Tree` is the serialised CURRENT router tree, so
 * it depends on which route the operator navigated FROM, and offline it is
 * different again: the app boots from the shell fallback below, which answers
 * the launch URL with a document belonging to some other route, leaving the
 * router's idea of the tree unlike anything recorded online. A cached payload
 * therefore almost never matched the request that needed it, and `ignoreSearch`
 * could not help — it ignores the query string, not the Vary headers.
 *
 * Measured on an iPhone 2026-09-10, with BOTH the payload and the route
 * cached: tapping a task flashed the task screen and then dropped the operator
 * back on the task LIST. The flash was Next's optimistic render; the list was a
 * foreign document handed over by the shell fallback after the MPA reload.
 */
async function networkFirstRsc(request) {
    const cache = await caches.open(RSC_CACHE);
    try {
        const res = await fetch(request);
        // Served, never stored: a prefetch payload is partial. See isRscPrefetch.
        if (res.ok && !isRscPrefetch(request)) {
            // The route is reachable right now, so take the document too —
            // without it this payload is useless the moment Next falls back to
            // a full page load. Fire-and-forget.
            warmDocumentFor(request);
            const copy = res.clone();
            cache
                .put(request, copy)
                .then(() => evictCacheOverBudget(cache, RSC_CACHE_BUDGET_BYTES))
                .catch((err) => {
                    console.warn('[sw] RSC_CACHE put failed', request.url, err);
                });
        }
        return res;
    } catch (err) {
        // NEWEST match, not the oldest. `Cache.match()` resolves to
        // `matchAll()[0]` and the Query Cache walks its request/response list
        // in INSERTION order, so the first entry wins — and Next prefetches on
        // link render and navigates on tap, which means the PREFETCH entry is
        // always the older one. `match()` would therefore hand back a partial
        // tree whenever both exist for a URL.
        //
        // dropPrefetchRscEntries() also prevents that, but it leans on
        // `Cache.keys()` preserving request headers, which is not something to
        // stake the operator's screen on in WebKit. This does not depend on it:
        // the navigation entry is `put` after the prefetch entry by
        // construction, so the last match is the right one either way. It also
        // picks the freshest of several navigation payloads for one pathname.
        const exact = await cache.matchAll(request, { ignoreVary: true });
        if (exact.length > 0) return exact[exact.length - 1];
        const loose = await cache.matchAll(request, { ignoreSearch: true, ignoreVary: true });
        if (loose.length > 0) return loose[loose.length - 1];
        throw err;
    }
}
/**
 * The URLs an operator can arrive at without having asked for a SPECIFIC
 * screen — a Home Screen launch (`start_url` is /tenants, see
 * public/manifest.webmanifest) or the bare origin. Only these may be answered
 * with a cached document belonging to some other route; see the shell fallback
 * in the navigate branch for why that is a lie anywhere else.
 */
const SHELL_FALLBACK_PATHS = new Set(['/', '/tenants']);

function isShellFallbackEligible(url) {
    return SHELL_FALLBACK_PATHS.has(url.pathname);
}

/**
 * Last-resort offline document, in the two honest flavours.
 *
 * `launch` true  — the operator opened the app and nothing at all is cached.
 * `launch` false — they asked for a screen that was never opened with signal,
 *                  so there is genuinely nothing stored to render. Saying that
 *                  is worth more than showing them a different screen: the
 *                  whole class of offline bug in this worker has been an
 *                  absence dressed up as an answer.
 */
/**
 * Belt-and-braces. `URL.pathname` percent-encodes `<` and `&` before this ever
 * sees them — verified: `new URL('https://x/a/<img>').pathname` is
 * `/a/%3Cimg%3E` — so there is deliberately NO test for this, because any test
 * would pass whether or not the function existed. It stays because the
 * argument is a plain string parameter and a future caller need not be a
 * pathname.
 */
function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function offlineDocument(launch, pathname) {
    // The path is ON THE PAGE deliberately. Both flavours of this document
    // looked identical from a photograph, so "the app would not launch" and
    // "that one screen was not cached" were the same screenshot — and telling
    // them apart cost a whole round-trip to a person standing in a field.
    // It is also just honest: naming the screen that is missing is more useful
    // to the operator than saying "this screen".
    const where = pathname
        ? '<p style="opacity:.5;font-size:12px;margin-top:24px;font-family:ui-monospace,monospace;word-break:break-all">' +
          escapeHtml(pathname) +
          '</p>'
        : '';
    const body = launch
        ? '<h1 style="color:#86efac">Offline</h1><p>You\u2019re offline. Marked jobs are queued and will sync when you reconnect.</p>'
        : '<h1 style="color:#86efac">Not saved for offline</h1><p>This screen wasn\u2019t opened while you had signal, so there is nothing stored to show.</p><p>Marked jobs are still queued and will sync when you reconnect.</p><p style="margin-top:24px"><a href="/tenants" style="color:#86efac">Back to the app</a></p>';
    return new Response(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title><body style="font-family:system-ui;background:#05231B;color:#DCEBE4;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;padding:0 24px;max-width:32rem">' +
            body +
            where +
            '</div></body>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    );
}

const PRECACHE = ['/icon.svg', '/manifest.webmanifest'];

// ── Outbox IndexedDB contract (shared with src/lib/offline/idb-outbox.ts) ──
// One object store, keyPath 'id', holds two item kinds: `mutation` (JSON
// body, default when `kind` is absent) and `photo` (a `blob` Blob stored
// natively + `fileName`/`fileType`, replayed as multipart). flushOutbox below
// branches on `item.kind` — kept in lockstep with fetchSender in
// src/lib/offline/sync.ts.
const OUTBOX_DB = 'agri-offline';
const OUTBOX_DB_VERSION = 2;
/** Delivery receipts — mirrors RECEIPT_STORE_NAME in src/lib/offline/idb-outbox.ts. */
const OUTBOX_RECEIPT_STORE = 'delivered';
const OUTBOX_STORE = 'outbox';
const OUTBOX_MAX_ATTEMPTS = 8; // mirrors MAX_ATTEMPTS in sync.ts
const FLUSH_OUTBOX_TAG = 'flush-outbox';

/**
 * Does a 2xx mean this item is FINISHED? (#1870)
 *
 * MIRRORS `responseSatisfiesExpectation` in src/lib/offline/outbox.ts. This
 * file cannot import from `src/` — it is served as a static asset and parsed
 * by the browser as a classic worker — so the two copies are kept in lockstep
 * BY HAND, exactly like OUTBOX_MAX_ATTEMPTS and the 426 arm above.
 * `tests/guards/outbox-completion-mirrors-the-sw.test.ts` is what enforces it,
 * because the comment two hundred lines up saying "NOTHING enforces the
 * mirror" was true and this is the half where being wrong is invisible: the
 * page drain and this one share a queue, so a worker that drops an unfinished
 * item undoes the page's resume with no trace but a receipt.
 *
 * No expectation → finished, so every other write behaves exactly as before.
 * An expectation that cannot be evaluated → NOT finished, so the item is
 * retained. Retaining costs a retry the Idempotency-Key dedupes; the other
 * direction loses field work out of a compliance register.
 */
function swResponseSatisfiesExpectation(expectation, body) {
    if (expectation === undefined || expectation === null) return true;
    if (body === null || typeof body !== 'object') return false;
    const actual = body[expectation.field];
    return typeof actual === 'number' && actual === expectation.equals;
}
/** Posted to clients when the worker finds the outbox database rebuilt. */
const OUTBOX_RECREATED_MSG = 'outbox-db-recreated';

self.addEventListener('install', (event) => {
    // Precache the shell, but do NOT skipWaiting — a deploy mid-field-session
    // must not hot-swap the SW under an operator who's mid-queue on flaky
    // signal. The new worker parks in the "waiting" state; ServiceWorkerRegistrar
    // surfaces an "Update ready — refresh" prompt and only sends SKIP_WAITING
    // (below) on the operator's consent. Otherwise the update applies on the
    // next natural launch.
    event.waitUntil(
        caches.open(STATIC_CACHE).then((cache) => cache.addAll(PRECACHE)),
    );
});

/**
 * Drop ONLY the prefetch-shaped entries from the RSC bucket.
 *
 * #871 stored prefetch payloads alongside navigation payloads; the Cache API
 * kept them apart by `Vary`, which #880 deliberately stopped honouring. A
 * partial prefetch tree served for a real navigation renders half a page, so
 * those entries have to go.
 *
 * What must NOT go is the whole bucket, and that mistake is the reason this
 * function exists. #880 purged RSC_CACHE on every activate, reasoning that
 * flight payloads are build-scoped. Two things were wrong with it:
 *
 *   - `activate` fires when THIS FILE changes, not when the app is rebuilt —
 *     18 of the last 200 commits touched public/sw.js. So it never was a
 *     staleness control; `networkFirstRsc` is network-first and rewrites every
 *     entry the next time there is signal, which is the real one.
 *   - It ran at precisely the wrong moment. The worker does not `skipWaiting`,
 *     so it activates on a LATER launch than the one that installed it —
 *     measured on an iPhone 2026-09-11: the operator relaunched with signal,
 *     opened a task to cache it, force-quit, then relaunched in airplane mode.
 *     THAT launch is where the new worker activated, and the purge deleted the
 *     payload the operator had just gone and fetched. They got "Not saved for
 *     offline" for a screen they had saved sixty seconds earlier.
 *
 * `Cache.keys()` returns the stored REQUESTS with their headers, so the same
 * predicate that decides what to store decides what to evict. Idempotent: once
 * networkFirstRsc stops storing prefetches, later activations find nothing.
 */
async function dropPrefetchRscEntries() {
    try {
        const cache = await caches.open(RSC_CACHE);
        const keys = await cache.keys();
        const stale = keys.filter((req) => isRscPrefetch(req));
        await Promise.all(stale.map((req) => cache.delete(req)));
    } catch (err) {
        // Never let a cleanup failure block activation.
        console.warn('[sw] prefetch RSC cleanup failed', err);
    }
}

/**
 * Activate: reclaim old caches, drop partial prefetch payloads — and do NOT
 * call `self.clients.claim()`.
 *
 * ## Why the claim is gone (#1076 / #1862, 2026-10-21)
 *
 * This file already refuses `skipWaiting` so that a deploy never hot-swaps
 * under an operator mid-queue on flaky signal. `clients.claim()` was the same
 * disruption applied one step earlier: on a FIRST install there is no
 * incumbent to wait for, so the worker activates immediately and claimed the
 * page that had just registered it — taking control of a live document
 * mid-session, which is the thing the rest of this file is written to avoid.
 *
 * The cost of that showed up as an E2E flake family rather than as a bug
 * report, which is why it survived two fixes. `known-flakes.json` records the
 * shape: *"the click is made, the navigation never completes, and the page is
 * still on the list."* #1329 identified a `controllerchange` reload as one
 * cause and removed it; #1076's own fix gave the paint a 30s budget. Measured
 * over 19 main runs on 2026-10-20/21, AFTER both: `entity-detail-layout` still
 * fails an attempt in 26.3% of runs, with `SW controlling: yes` and the URL
 * back on the list at failure. A budget cannot fix a transition that is
 * dropped rather than slow, and the reload was not the only way a controller
 * change lands mid-transition — taking control was.
 *
 * ## What this costs, stated rather than glossed
 *
 * A first visit's FIRST page view is now uncontrolled, so dynamic page and
 * data caching for that one view does not happen. The `install` precache still
 * runs, so the shell and static assets are stored regardless; control — and
 * with it the RSC/document/data caching — begins at the next navigation.
 * That is the standard worker lifecycle, and it is the trade this file already
 * makes everywhere else: offline coverage arrives a beat later in exchange for
 * never changing the page under someone using it.
 *
 * ## Nothing depended on the claim
 *
 * - The consented-update path does not: `SKIP_WAITING` activates the new
 *   worker, and `ServiceWorkerRegistrar` reloads on the new worker's own
 *   `activated` statechange or its fallback timer, not only on
 *   `controllerchange`. The reloaded document is controlled by the active
 *   worker because it is a fresh navigation, which is what claiming was
 *   standing in for.
 * - `tests/e2e/mobile/offline-basemap.spec.ts` does not: it opens the page so
 *   the worker registers and then RELOADS, with a comment saying exactly why.
 *   It was already written against this lifecycle.
 *
 * ## The prediction, so this is falsifiable
 *
 * If dropping the claim is the cause, `entity-detail-layout`'s 26.3% should go
 * to zero. 0 occurrences over 20 runs bounds the rate under ~15%, which would
 * be strong but not conclusive; the ledger entries stay until a longer window
 * says so. If the rate is unchanged, this was not it, and the diagnostics
 * wired into `expectRouteTransition`'s paint path in the same change will say
 * whether a navigation was ever committed.
 */
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches
            .keys()
            .then((keys) =>
                Promise.all(
                    keys.filter((k) => !k.startsWith(CACHE_VERSION)).map((k) => caches.delete(k)),
                ),
            )
            .then(() => dropPrefetchRscEntries()),
    );
});

function isStaticAsset(url) {
    return (
        url.pathname.startsWith('/_next/static/') ||
        // `m?js` deliberately: MapLibre v6 boots its worker from the real path
        // /maplibre/maplibre-gl-worker.mjs (see MapCanvas.tsx's workerUrl note),
        // which is not under /_next/static/. Matching only `js` left it
        // uncached, so offline the map — 60vh of the operator's screen on a
        // phone — was an empty rectangle with no spinner, icon or error, since
        // MapCanvas registers no onError. (It had a maplibre-gl-shared.mjs
        // sibling with the same problem until maplibre 6.15 inlined that chunk
        // into the worker — #2443.) STATIC_CACHE_MAX_ENTRIES is a COUNT, so the
        // extra entry costs nothing.
        /\.(?:css|m?js|woff2?|ttf|svg|png|jpg|jpeg|gif|webp|ico)$/.test(url.pathname)
    );
}

// Narrow allowlist of field GET endpoints worth caching for offline open.
// Scoped on purpose — NOT a blanket /api cache (avoids stale/leaky tenant
// data). Covers: a location, its parcels, a field-operation, the operator's
// farm-task queue, and the same-origin parcel MVT tiles for a location.
function isFieldDataRequest(url) {
    if (!url.pathname.startsWith('/api/')) return false;
    return (
        /\/locations\/[^/]+(?:\/parcels)?$/.test(url.pathname) ||
        // Parcel vector tiles: /api/t/<slug>/locations/<id>/tiles/<z>/<x>/<y>.pbf
        // Same-origin geometry — cache so a previously-viewed field keeps its
        // parcel outlines offline. Bounded: only tenant parcel tiles, never
        // arbitrary /api. (Roadmap-6 P1 — scoped addition, see
        // offline-pwa-coverage guardrail.)
        /\/locations\/[^/]+\/tiles\/\d+\/\d+\/\d+(?:\.pbf)?$/.test(url.pathname) ||
        /\/field-operations\/[^/]+$/.test(url.pathname) ||
        // The task DETAIL. `/farm-tasks` below is the LIST, and matching the
        // list does NOT match this — which is why an operator could see every
        // task offline and open NONE of them. Reported from a phone,
        // 2026-09-11: "i never reach the assigned to screen offline — when i
        // click a task the red sign appears". The navigation was fine by then;
        // the page simply had no data to render and said so.
        //
        // Deliberately `[^/]+$`: it takes /tasks/<id> and not /tasks/<id>/links
        // or /comments (both tab-gated, and the default tab is `overview`), not
        // the /tasks list, and not /tasks/bulk/*. Writes never reach here — the
        // fetch handler returns early on `method !== 'GET'`.
        /\/tasks\/[^/]+$/.test(url.pathname) ||
        /\/farm-tasks(?:$|\?)/.test(url.pathname) ||
        url.pathname.endsWith('/farm-tasks')
    );
}

// Network-first with a cache fallback: fresh when online, last-viewed when
// offline. Only successful responses are cached.
async function networkFirstData(request) {
    const cache = await caches.open(DATA_CACHE);
    try {
        const res = await fetch(request);
        if (res.ok) {
            await cache.put(request, res.clone());
            await evictCacheOverBudget(cache, DATA_CACHE_BUDGET_BYTES);
        }
        return res;
    } catch (err) {
        const cached = await cache.match(request);
        if (cached) return cached;
        throw err;
    }
}

// ── Offline basemap pack (dedicated BASEMAP_CACHE, LRU + byte budget) ───
//
// The bounded, user-initiated per-location basemap pack (Roadmap-6 P1b).
// STRICTLY the same-origin basemap tile route — NOT arbitrary /api, and
// deliberately separate from the parcel field-data path (isFieldDataRequest /
// DATA_CACHE), which is owned by its own PR. Shape:
//   /api/t/<slug>/locations/<id>/basemap/<z>/<x>/<y>[.pbf]
function isBasemapRequest(url) {
    if (!url.pathname.startsWith('/api/')) return false;
    return /\/locations\/[^/]+\/basemap\/\d+\/\d+\/\d+(?:\.pbf)?$/.test(url.pathname);
}

// Size of a cached basemap response, from Content-Length (tiles are tiny +
// carry it). Falls back to a small constant so an absent header can't make a
// tile look free and defeat the budget.
function basemapEntrySize(response) {
    const len = response && response.headers ? response.headers.get('Content-Length') : null;
    const n = len ? parseInt(len, 10) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : 8 * 1024;
}

// Pure LRU eviction predicate — MIRRORS selectBasemapEvictions in
// src/lib/offline/basemap-pack.ts (unit-tested there; the SW can't import from
// src/, so the logic is duplicated and kept in lockstep by the
// offline-pwa-coverage guardrail). `entries` are ordered oldest-first; returns
// the prefix of keys to evict so the remaining total sits at/under budget.
function selectBasemapEvictions(entries, budgetBytes) {
    let total = entries.reduce((sum, e) => sum + Math.max(0, e.size), 0);
    const evict = [];
    for (let i = 0; i < entries.length && total > budgetBytes; i++) {
        evict.push(entries[i].key);
        total -= Math.max(0, entries[i].size);
    }
    return evict;
}

// Evict least-recently-used entries until a cache is within budget.
// Cache Storage preserves insertion order, so `cache.keys()` order is
// oldest-first. For BASEMAP_CACHE, cacheFirstBasemap additionally moves a
// touched tile to the newest end (delete-then-put) on every hit, making
// that order a true LRU; the tenant caches are network-first and rewrite
// on each fetch, so for them it is insertion order, which is the right
// approximation and never evicts something just written.
async function evictCacheOverBudget(cache, budgetBytes) {
    const keys = await cache.keys();
    const entries = [];
    for (const req of keys) {
        const res = await cache.match(req);
        entries.push({ key: req.url, request: req, size: basemapEntrySize(res) });
    }
    const evictUrls = new Set(selectBasemapEvictions(entries, budgetBytes));
    await Promise.all(
        entries.filter((e) => evictUrls.has(e.key)).map((e) => cache.delete(e.request)),
    );
}

// Trim STATIC_CACHE to its entry cap, oldest first.
//
// `cache.keys()` is last-successful-`put` order — a put on an existing key
// removes the old record and appends a new one — and the stale-while-revalidate
// branch re-puts every asset the CURRENT build requests on each online load. So
// live chunks ride at the newest end and the leading entries are the ones no
// page references any more.
//
// Deliberately does NOT reuse `evictCacheOverBudget`: that walks the cache with
// a sequential `await cache.match` PER ENTRY to size it, which on this cache
// means hundreds of disk-backed Response opens per sweep on a low-end phone,
// and every one of those awaits widens the window in which a concurrently
// re-put hot asset can be deleted by a stale victim list. One `keys()` and the
// deletes is all a count needs.
let staticEvictionInFlight = null;
async function trimStaticCache(cache) {
    const keys = await cache.keys();
    const over = keys.length - STATIC_CACHE_MAX_ENTRIES;
    if (over <= 0) return;
    await Promise.all(keys.slice(0, over).map((req) => cache.delete(req)));
}

// One sweep at a time: a page load puts dozens of assets, and running a sweep
// per put would repeat the same walk dozens of times. Only ever reached from
// the network-success path below, so it cannot run while offline — an offline
// cold launch reads this cache and must never prune it.
function enforceStaticBudget(cache) {
    if (staticEvictionInFlight) return staticEvictionInFlight;
    staticEvictionInFlight = trimStaticCache(cache)
        .catch(() => {})
        .then(() => {
            staticEvictionInFlight = null;
        });
    return staticEvictionInFlight;
}

// Kept as a named wrapper: the offline-pwa-coverage guardrail pins this
// symbol, and the basemap budget is the one that mirrors a constant in
// src/lib/offline/basemap-pack.ts.
async function evictBasemapOverBudget(cache) {
    return evictCacheOverBudget(cache, BASEMAP_CACHE_BUDGET_BYTES);
}

// Cache-FIRST for basemap tiles: they're immutable natural-earth geometry, so
// a cached tile is served instantly (and works offline). On a hit we bump
// recency (delete-then-put) so the LRU order stays honest; on a miss we fetch,
// store, and enforce the byte budget.
async function cacheFirstBasemap(request) {
    const cache = await caches.open(BASEMAP_CACHE);
    const cached = await cache.match(request);
    if (cached) {
        // Bump recency: move this tile to the newest end of the insertion order.
        cache
            .delete(request)
            .then(() => cache.put(request, cached.clone()))
            .catch(() => {});
        return cached;
    }
    const res = await fetch(request);
    // 204/304 carry no body — don't cache an empty tile as if it were data.
    if (res && res.ok && res.status === 200) {
        await cache.put(request, res.clone());
        await evictBasemapOverBudget(cache);
    }
    return res;
}

// ── Web Share Target (P11.5, #1202) ─────────────────────────────────────
//
// `manifest.webmanifest` declares `share_target` → POST multipart to
// SHARE_TARGET_PATH. Android delivers that as a top-level POST navigation, and
// it is answered HERE rather than by the server, for two reasons:
//
//   - The person may be signed out. A server POST handler would have to
//     answer before sign-in and the photo would be lost; stashed here, it
//     survives the round trip through /login.
//   - The bytes never reach the server by this path at all. The landing page
//     reads the stash and hands the File to an EXISTING upload route, which is
//     where scanning happens (`scanOrRefuse` / `ingestUploadedFile`). This
//     worker is not an upload path and must never become one.
//
// The stash is ONE entry: a new share replaces the last. The landing page
// deletes it once read, and `sweepClientStores` removes an entry older than
// its window, so a share nobody finished does not stay on the phone. These
// three names are mirrored in src/lib/pwa/share-stash.ts (this file cannot
// import from src/) and held in lockstep by tests/unit/pwa/share-target-sw.test.ts.
const SHARE_CACHE = `${CACHE_VERSION}-share`;
const SHARE_TARGET_PATH = '/share-target';
const SHARE_LANDING_PATH = '/share';
const SHARE_STASH_KEY = '/__share-stash/photo';
// The manifest's `params.files[0].name`.
const SHARE_FILE_FIELD = 'photo';
// The manifest's `params.title` / `text` / `url` (#3685). They travel in a
// header of the ONE entry, beside the photo or with no photo at all, so the
// stash stays one entry and a page that knows nothing of text still reads the
// photo. The cut only bounds what a POST can leave here: it is far past what a
// channel post holds, so the page says a cut text is too long.
const SHARE_TEXT_FIELDS = ['title', 'text', 'url'];
const SHARE_TEXT_MAX = 8000;
// P11.9 — what the stash will hold. Mirrored by hand (this file cannot import
// from src/): the manifest's `accept` list, which is `PHOTO_HINT_MEDIA`, and
// `PHOTO_HINT_MAX_BYTES` from src/app-layer/usecases/photo-hint.ts, the
// strictest destination, so every choice can take what is stashed. Held
// equal by tests/unit/pwa/share-target-sw.test.ts. The declared type is the
// sender's claim; the server still sniffs the bytes.
//
// No `Sec-Fetch-Site` check here: whether a fetch-metadata header is visible
// to a worker on a share-sheet launch is not something this file can rely on,
// and refusing the real launch would lose the photo. The caps bound what any
// POST can leave on the phone instead.
const SHARE_MAX_BYTES = 8 * 1024 * 1024;
const SHARE_ACCEPT = ['image/jpeg', 'image/png', 'image/webp'];

function isShareTargetPost(request) {
    if (request.method !== 'POST') return false;
    try {
        const url = new URL(request.url);
        return url.origin === self.location.origin && url.pathname === SHARE_TARGET_PATH;
    } catch {
        return false;
    }
}

async function stashShare(request) {
    try {
        const form = await request.formData();
        const file = form
            .getAll(SHARE_FILE_FIELD)
            .find((f) => f && typeof f === 'object' && typeof f.arrayBuffer === 'function' && f.size > 0);
        const text = {};
        for (const field of SHARE_TEXT_FIELDS) {
            const value = form.get(field);
            if (typeof value === 'string' && value.trim()) text[field] = value.slice(0, SHARE_TEXT_MAX);
        }
        const cache = await caches.open(SHARE_CACHE);
        // One share at a time: whatever an earlier, unfinished share left
        // goes before this one lands.
        for (const key of await cache.keys()) await cache.delete(key);
        if (!file && Object.keys(text).length === 0) {
            return Response.redirect(`${SHARE_LANDING_PATH}?state=empty`, 303);
        }
        if (file && (file.size > SHARE_MAX_BYTES || !SHARE_ACCEPT.includes(file.type))) {
            return Response.redirect(`${SHARE_LANDING_PATH}?state=unsupported`, 303);
        }
        await cache.put(
            SHARE_STASH_KEY,
            new Response(file || '', {
                headers: {
                    'content-type': file ? file.type : 'text/plain',
                    'x-agrent-shared-at': String(Date.now()),
                    'x-agrent-file-name': encodeURIComponent((file && file.name) || 'photo'),
                    'x-agrent-share-text': encodeURIComponent(JSON.stringify(text)),
                },
            }),
        );
        return Response.redirect(SHARE_LANDING_PATH, 303);
    } catch (err) {
        console.warn('[sw] share stash failed', err);
        return Response.redirect(`${SHARE_LANDING_PATH}?state=failed`, 303);
    }
}

self.addEventListener('fetch', (event) => {
    const { request } = event;
    // The ONE non-GET the worker answers: the Web Share Target POST (P11.5).
    // It is not a write to this app — it is Android handing us a share — and
    // it is answered entirely on the device, so nothing reaches the server.
    if (isShareTargetPost(request)) {
        event.respondWith(stashShare(request));
        return;
    }
    if (request.method !== 'GET') return; // writes never touched by the SW
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return; // third-party → passthrough

    if (url.pathname.startsWith('/api/')) {
        // Offline-first for the narrow field-data GETs; the bounded basemap
        // pack is cache-first in its OWN dedicated cache; everything else
        // under /api stays network-only (the app + SWR own freshness).
        if (isBasemapRequest(url)) event.respondWith(cacheFirstBasemap(request));
        else if (isFieldDataRequest(url)) event.respondWith(networkFirstData(request));
        return;
    }

    // Static assets: stale-while-revalidate.
    if (isStaticAsset(url)) {
        event.respondWith(
            caches.open(STATIC_CACHE).then(async (cache) => {
                const cached = await cache.match(request);
                const network = fetch(request)
                    .then((res) => {
                        if (res.ok) {
                            // Bound the cache after the write lands. Eviction is
                            // oldest-first by last successful put, and this
                            // branch re-puts every asset the CURRENT build
                            // requests on each online load — so live chunks ride
                            // at the newest end and only ones no page references
                            // any more age out.
                            cache
                                .put(request, res.clone())
                                .then(() => enforceStaticBudget(cache))
                                .catch(() => {});
                        }
                        return res;
                    })
                    .catch(() => cached);
                return cached || network;
            }),
        );
        return;
    }

    // Client-side route changes ask for a flight payload, not a document.
    if (isRscRequest(request, url)) {
        event.respondWith(networkFirstRsc(request));
        return;
    }

    // Navigations: network-first with a cached-document fallback so a
    // previously-opened field route still opens offline.
    if (request.mode === 'navigate') {
        event.respondWith(
            fetch(request)
                .then((res) => {
                    if (res.ok) {
                        // A REDIRECTED response cannot be replayed for a
                        // navigation: the browser refuses a service-worker
                        // response whose `redirected` flag is set, so the cache
                        // entry is dead weight even when the put succeeds.
                        //
                        // This is not an edge case here — it is the START_URL.
                        // `/tenants` (public/manifest.webmanifest) 307s to
                        // /login when signed out and to /t/<slug>/dashboard for
                        // a single-tenant user (src/app/tenants/page.tsx:52).
                        // So the one URL a Home Screen launch requests was the
                        // one URL that could never be served offline, and the
                        // failure was silent in both directions: no catch here,
                        // and an absent entry is indistinguishable from an
                        // entry that was never written (#851).
                        //
                        // Rebuilding the Response drops the redirected flag
                        // while keeping status, headers and body, so the entry
                        // is replayable. Cached under the ORIGINAL request,
                        // because that is what the next launch asks for.
                        const copy = res.redirected
                            ? new Response(res.clone().body, {
                                  status: res.status,
                                  statusText: res.statusText,
                                  headers: res.headers,
                              })
                            : res.clone();
                        caches
                            .open(PAGE_CACHE)
                            .then(async (cache) => {
                                await cache.put(request, copy);
                                await evictCacheOverBudget(cache, PAGE_CACHE_BUDGET_BYTES);
                            })
                            .catch((err) => {
                                // Never silent again. A failed write here costs
                                // the offline launch, and used to do so without
                                // a single line anywhere saying it had happened.
                                console.warn('[sw] PAGE_CACHE put failed', request.url, err);
                            });
                    }
                    return res;
                })
                .catch(async () => {
                    const cached = await caches.match(request);
                    if (cached) return cached;

                    // ── Shell fallback ──────────────────────────────────
                    // An exact-URL match is not enough, because the URL a
                    // Home Screen launch requests can NEVER be cached.
                    //
                    // `start_url` is /tenants (public/manifest.webmanifest),
                    // and it always redirects — to /login signed out, or to
                    // /t/<slug>/dashboard for a single-tenant user. A
                    // navigation request carries `redirect: 'manual'`, so
                    // `fetch(request)` on it returns an OPAQUE REDIRECT:
                    // status 0, ok false, redirected false. The `if (res.ok)`
                    // above is therefore false for the one URL every launch
                    // asks for, and no amount of fixing the redirected-response
                    // path helps — that path is for FOLLOWED redirects, which
                    // navigations do not produce.
                    //
                    // Measured on an iPhone 2026-09-10: PAGE_CACHE entries=1
                    // after repeated online launches, and that one entry was
                    // never the start_url.
                    //
                    // So serve any cached document rather than nothing. This is
                    // the ordinary PWA app-shell fallback; without it an
                    // offline-first app cannot open offline at all. Most recent
                    // first — it is the closest to what the operator was last
                    // looking at.
                    //
                    // ── but ONLY for a launch URL ───────────────────────
                    // Answering a DEEP route with a foreign document is not a
                    // degraded version of the right answer, it is a wrong
                    // answer that looks like a right one. The document carries
                    // its own inlined flight data, so the router renders THAT
                    // route while the address bar holds the requested one.
                    //
                    // On an iPhone, 2026-09-10: the operator tapped a task,
                    // Next fell back to an MPA load of /t/<slug>/field/<id>,
                    // this fallback handed back the most recent document —
                    // My work — and the operator was silently returned to the
                    // list they had just tapped out of. Reported as *"it
                    // flashes the screen of the task, but then returns to the
                    // tasks screen"*. Nothing anywhere said a navigation had
                    // failed.
                    //
                    // A launch URL is the one case where this is honest: the
                    // operator asked for "the app", not for a specific screen,
                    // and /tenants can never be cached under its own key
                    // (see the opaque-redirect note above).
                    if (isShellFallbackEligible(url)) {
                        const pages = await caches.open(PAGE_CACHE);
                        const keys = await pages.keys();
                        if (keys.length > 0) {
                            // ignoreVary because this path is "serve ANY document"
                            // by definition — PAGE_CACHE entries carry Next's
                            // `Vary` too, and a strict match here could only
                            // ever turn a deliberate substitution into a miss.
                            const shell = await pages.match(keys[keys.length - 1], { ignoreVary: true });
                            if (shell) return shell;
                        }
                    }

                    return offlineDocument(isShellFallbackEligible(url), url.pathname);
                }),
        );
    }
});

// ── Background Sync: replay the IndexedDB outbox ───────────────────────

/**
 * Does the outbox database exist RIGHT NOW?
 *
 * `indexedDB.open` has no read-only mode: opening an absent database CREATES
 * it. That is why this check exists — see `openOutboxDb` below for why the
 * worker must never be the one to create it. Returns `null` where the browser
 * has no `databases()` (pre-14 WebKit), meaning "cannot tell".
 */
async function outboxDbExists() {
    if (typeof indexedDB.databases !== 'function') return null;
    try {
        return (await indexedDB.databases()).some((d) => d.name === OUTBOX_DB);
    } catch {
        return null;
    }
}

/**
 * Open the outbox, reporting whether THIS open had to create the store.
 *
 * Creating it is never routine here: the worker only ever READS a queue the
 * page wrote, so an absent store means the database was destroyed — an
 * eviction. That event is the app's only exact eviction signal
 * (`IndexedDbOutboxStore.wasRecreated`), it is delivered once, to whoever
 * opens first, and only the PAGE can act on it. A worker that quietly
 * recreated the store consumed the signal and the operator was never told
 * their queued work had been deleted. See `flushOutbox`.
 */
function openOutboxDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(OUTBOX_DB, OUTBOX_DB_VERSION);
        let created = false;
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
                created = true;
                db.createObjectStore(OUTBOX_STORE, { keyPath: 'id' });
            }
            // Added at version 2. Guarded, like the queue above, so an
            // ordinary version bump never looks like a recreation.
            if (!db.objectStoreNames.contains(OUTBOX_RECEIPT_STORE)) {
                db.createObjectStore(OUTBOX_RECEIPT_STORE, { keyPath: 'id' });
            }
        };
        req.onsuccess = () => resolve({ db: req.result, created });
        req.onerror = () => reject(req.error || new Error('indexedDB.open failed'));
    });
}

/** Tell every open client the queue's database was rebuilt underneath it. */
async function reportOutboxRecreated() {
    const clients = await self.clients.matchAll({ includeUncontrolled: true });
    clients.forEach((c) => c.postMessage({ type: OUTBOX_RECREATED_MSG }));
}
// Record that an item was removed DELIBERATELY. The page subtracts these before
// deciding anything was lost — without them a worker drain is indistinguishable
// from an eviction, because the worker cannot write localStorage and so leaves
// no other trace. Mirrors src/lib/offline/delivery-receipts.ts.
/**
 * Write a park back ONLY if the row is still queued.
 *
 * `idbWrite(db, 'put', ...)` is an upsert, and the PAGE drains this same queue
 * concurrently, so an unguarded park re-creates a row the page already
 * delivered and removed — a permanently blocked copy of a write that is on the
 * server. The 409 arm has always guarded; #923 gave the auth, exhausted and
 * refused arms the same guard, which matters far more now that a refusal is
 * parked instead of deleted. Mirrors `parkIfStillQueued` in
 * src/lib/offline/sync.ts.
 */
async function parkIfStillQueued(db, item, patch) {
    const current = await idbGetAll(db);
    if (!current.some((i) => i.id === item.id)) return false;
    await idbWrite(db, 'put', { ...item, ...patch });
    return true;
}

function idbNoteDelivered(db, id) {
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(OUTBOX_RECEIPT_STORE, 'readwrite');
            tx.objectStore(OUTBOX_RECEIPT_STORE).put({ id, at: Date.now() });
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        } catch {
            resolve(); // a missing receipt must never break the drain
        }
    });
}

function idbGetAll(db) {
    return new Promise((resolve, reject) => {
        const rq = db.transaction(OUTBOX_STORE, 'readonly').objectStore(OUTBOX_STORE).getAll();
        rq.onsuccess = () => resolve(rq.result || []);
        rq.onerror = () => reject(rq.error);
    });
}
function idbWrite(db, op, arg) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(OUTBOX_STORE, 'readwrite');
        const store = tx.objectStore(OUTBOX_STORE);
        op === 'put' ? store.put(arg) : store.delete(arg);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}
function isTransient(status) {
    // status 0 = network throw. 408 + 5xx are retryable-with-attempt-bump.
    // 429 is handled separately (retain, no bump, stop the burst) — see below.
    return status === 408 || status >= 500;
}

// The 403 codes that are about WHO is asking, so every queued item would meet
// the same answer. A hand copy of SESSION_REFUSAL_CODES and `isSessionRefusal`
// in src/lib/offline/sync.ts, where the reasons are;
// tests/guards/outbox-session-refusals-mirror-the-sw.test.ts compares the lists.
const SW_SESSION_REFUSAL_CODES = new Set([
    'MFA_REQUIRED',
    'TERMS_ACCEPTANCE_REQUIRED',
    'ACCESS_KEY_REQUIRED',
    'AGE_CONFIRMATION_REQUIRED',
    'ACCOUNT_SUSPENDED',
    'ACCOUNT_DELETION_PENDING',
    'PAST_DUE_RESTRICTED',
    'ENTRA_GROUP_REQUIRED',
    'CSRF_BLOCKED',
    'FORBIDDEN',
]);
function swIsSessionRefusal(status, code) {
    if (status === 401) return true;
    // No readable code counts as the session: that park clears itself.
    return status === 403
        && (typeof code !== 'string' || code === '' || SW_SESSION_REFUSAL_CODES.has(code));
}

// Replays every queued mutation once, applying the same policy as
// src/lib/offline/sync.ts (kept in lockstep). Rejects if work remains so the
// browser reschedules the sync (exponential backoff) until the queue drains.
//
// 429 is special: a reconnect burst can outrun the mutation rate limit. A 429
// is NOT the item's fault and WILL succeed later, so it must never bump the
// attempts counter (or a long burst would DROP a farmer's queued edits) and
// must stop the pass (no point replaying the rest into a closed window). We
// retain everything, surface the server's Retry-After to open clients, and
// throw so the browser reschedules the drain after backing off.
/**
 * Who does the SERVER say is signed in? (#932)
 *
 * A hand-mirror of `resolveWhoami` in src/lib/offline/whoami.ts, because a
 * service worker cannot import from `src/`. Same three outcomes, same reasons —
 * and like the rest of this file's outbox logic, NOTHING enforces the mirror,
 * so it is kept in lockstep by hand.
 *
 * The worker cannot use the page's user id: `setCurrentUserId` is fed from the
 * server-rendered layout, so that value belongs to the DOCUMENT, and this very
 * file replays cached documents. On a shared phone the shell fallback can hand
 * operator B a page rendered for A. Asking the server is the only way the
 * worker can know.
 *
 * THREE outcomes, never two. Collapsing "unknown" into either definite answer
 * is the defect the page-side module exists to avoid: a captive portal answers
 * 200 with HTML, a proxy answers 502, the version gate answers 426. None of
 * those is a 401.
 */
async function swResolveWhoami() {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
    try {
        const res = await fetch('/api/offline/whoami', {
            method: 'GET',
            cache: 'no-store',
            headers: { Accept: 'application/json' },
            credentials: 'same-origin',
            ...(controller ? { signal: controller.signal } : {}),
        });
        if (res.status === 401 || res.status === 403) return { kind: 'signed-out' };
        if (!res.ok) return { kind: 'unknown', reason: 'status:' + res.status };
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json') === false) {
            return { kind: 'unknown', reason: 'content-type:' + (contentType || 'absent') };
        }
        const body = await res.json().catch(() => null);
        if (!body || typeof body.userId !== 'string' || body.userId.length === 0) {
            return { kind: 'unknown', reason: 'body:no-user-id' };
        }
        return { kind: 'user', userId: body.userId };
    } catch (err) {
        const name = err && typeof err.name === 'string' ? err.name : 'unknown';
        return { kind: 'unknown', reason: 'throw:' + name };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function flushOutbox() {
    // An absent database has no queue to replay, so there is nothing to gain
    // by opening it — and everything to lose, because opening CREATES it and
    // destroys the page's eviction signal. Skip without touching it.
    if ((await outboxDbExists()) === false) return;

    let db;
    let created;
    try { ({ db, created } = await openOutboxDb()); } catch { return; }
    // `databases()` was unavailable and the store turned out to be absent, so
    // this open created it and consumed the signal. Hand it to the clients
    // rather than swallowing it; the queue is empty by definition.
    if (created) {
        try { db.close(); } catch { /* already closed */ }
        await reportOutboxRecreated();
        return;
    }
    let items;
    try { items = await idbGetAll(db); } catch { return; }
    items.sort((a, b) => a.createdAt - b.createdAt);

    // Establish WHO this drain is, once per pass, before sending anything.
    //
    // The page drain has skipped foreign items since #761; this one never has,
    // so on a shared device operator A's queued work replayed under whoever was
    // signed in at flush time — landing in a hash-chained AuditLog and, worse,
    // in `OperationParcel.completedByUserId`, a permanent domain column on a
    // БАБХ compliance record. `src/lib/auth/sign-out.ts` already PROMISES this
    // does not happen: "another operator signing in cannot send it either — it
    // is held, visibly, until its owner returns."
    //
    // Anything but a verified identity means the pass does not run. Holding
    // work costs a delayed sync that Background Sync will retry; sending it
    // unverified costs an attribution that cannot be corrected. The endpoint
    // ships in the same image as this file, so `unknown` here means a captive
    // portal, a proxy, or a rolled-back server — in every one of which the
    // writes themselves would not have landed cleanly either.
    const who = await swResolveWhoami();
    if (who.kind !== 'user') {
        const clients = await self.clients.matchAll({ includeUncontrolled: true });
        clients.forEach((c) => c.postMessage({ type: 'outbox-flush-deferred', reason: who.kind }));
        try { db.close(); } catch { /* already closed */ }
        // Throw only for `unknown` — a definite signed-out is not a transient
        // condition and rescheduling it burns the browser's sync budget.
        if (who.kind === 'unknown') throw new Error('outbox: identity unverified — reschedule sync');
        return;
    }
    const ownerUserId = who.userId;

    let transientRemains = false;
    let authBlocked = false;
    let rateLimited = false;
    let clientTooOld = false;
    let foreignHeld = false;
    let retryAfterSeconds;
    for (const item of items) {
        // Queued by a DIFFERENT operator on this device. Byte-for-byte the
        // page's rule (src/lib/offline/sync.ts): skip, never send, never drop.
        // It waits for its owner. Legacy items with no attribution still flush,
        // exactly as on the page.
        if (item.queuedByUserId && item.queuedByUserId !== ownerUserId) {
            foreignHeld = true;
            continue;
        }
        // Already parked as undeliverable — re-sending an auth-blocked item
        // before the operator signs in again just reproduces the 401.
        if (item.blocked) continue;
        // A parked 409 conflict awaits operator resolution in an open client —
        // never re-send it (would 409 again, or clobber once versions align).
        if (item.conflict) continue;

        let status = 0;
        let ok = false;
        let retryAfterHeader = null;
        let conflictBody;
        let completionBody;
        let refusalCode;
        try {
            let res;
            if (item.kind === 'photo') {
                // Binary path — reconstruct the multipart upload from the Blob
                // stored natively in IndexedDB (mirrors fetchSender in
                // src/lib/offline/sync.ts). The item id rides as
                // Idempotency-Key so a replay dedupes to exactly-once (a photo
                // can't attach twice). No Content-Type — the runtime sets the
                // multipart boundary.
                const fd = new FormData();
                fd.append('file', new File([item.blob], item.fileName, { type: item.fileType }));
                res = await fetch(item.url, {
                    method: item.method,
                    headers: { 'Idempotency-Key': item.id },
                    body: fd,
                    credentials: 'same-origin',
                });
            } else {
                res = await fetch(item.url, {
                    method: item.method,
                    // Idempotency-Key: the outbox id is the exactly-once handle
                    // (dedupe a replay). If-Match: the optimistic-lock version the
                    // client saw, so the server 409s a stale write, not a clobber.
                    headers: {
                        'Content-Type': 'application/json',
                        'Idempotency-Key': item.id,
                        ...(item.ifMatch !== undefined ? { 'If-Match': String(item.ifMatch) } : {}),
                    },
                    body: item.body !== undefined ? JSON.stringify(item.body) : undefined,
                    credentials: 'same-origin',
                });
            }
            status = res.status;
            ok = res.ok;
            if (status === 429) retryAfterHeader = res.headers.get('Retry-After');
            if (status === 409) conflictBody = await res.json().catch(() => undefined);
            if (status === 403) {
                const refusal = await res.json().catch(() => undefined);
                refusalCode = refusal && refusal.error ? refusal.error.code : undefined;
            }
            // Only for an item that declared an expectation, so no other
            // queued write pays a parse. Mirrors fetchSender in
            // src/lib/offline/sync.ts.
            if (ok && item.kind !== 'photo' && item.completeWhen !== undefined) {
                completionBody = await res.json().catch(() => undefined);
            }
        } catch {
            status = 0;
        }

        const finished =
            item.kind === 'photo'
            || swResponseSatisfiesExpectation(item.completeWhen, completionBody);

        if (ok && !finished) {
            // A 2xx that did not finish the work (#1870). Retain and re-send
            // under the same Idempotency-Key so the remainder lands rather
            // than duplicating what already did.
            //
            // The attempt IS counted — this one reached the server and got a
            // real answer, unlike the status === 0 arm below — and at
            // OUTBOX_MAX_ATTEMPTS it parks `exhausted` rather than being
            // deleted, because a partly-recorded treatment is the one thing in
            // this queue that cannot be reconstructed. Mirrors the page drain
            // in src/lib/offline/sync.ts.
            const next = { ...item, attempts: (item.attempts || 0) + 1 };
            if (next.attempts >= OUTBOX_MAX_ATTEMPTS) {
                await parkIfStillQueued(db, next, { blocked: 'exhausted' });
            } else {
                await parkIfStillQueued(db, next, {});
            }
            transientRemains = true;
        } else if (ok) {
            // Receipt then removal — see idbNoteDelivered.
            await idbNoteDelivered(db, item.id);
            await idbWrite(db, 'delete', item.id);
        } else if (status === 409) {
            // Optimistic-lock conflict — the row moved on while this edit sat
            // queued. Retain it (NON-transient: never dropped, never clobbered)
            // for the operator to resolve; stash the server state for the UI.
            // Guard against resurrection: a late 409 must not re-add an item the
            // operator already resolved (take-server removed it).
            const current = await idbGetAll(db);
            if (current.some((i) => i.id === item.id)) {
                await idbWrite(db, 'put', { ...item, conflict: { status: 409, server: conflictBody } });
            }
        } else if (status === 426) {
            // The BUILD is too old, not the work. The version gate in
            // src/middleware.ts answers before the handler runs, so it says
            // nothing about this payload, and every remaining item meets the
            // same answer. Environmental like a 429 below: retain untouched,
            // no attempt spent, stop the pass. It clears when the app updates.
            //
            // Deliberately NOT a park — `refused` is terminal, nothing clears a
            // blocked flag on its own, and parking would put the whole queue
            // behind a per-item discard for work that was never refused.
            //
            // Mirrors src/lib/offline/sync.ts. The two drains share this queue
            // and NOTHING enforces the mirror; they are kept in lockstep by hand.
            clientTooOld = true;
            break;
        } else if (status === 429) {
            // Rate limited — retain untouched (no attempts bump, never
            // dropped) and stop draining into the closed window.
            rateLimited = true;
            const parsed = retryAfterHeader ? parseInt(retryAfterHeader, 10) : NaN;
            if (Number.isFinite(parsed) && parsed >= 0) retryAfterSeconds = parsed;
            break;
        } else if (status === 0) {
            // Never reached the server. Retain untouched — no attempt spent.
            // Counting a dead radio as a failure marched work toward
            // OUTBOX_MAX_ATTEMPTS and then deleted it.
            transientRemains = true;
        } else if (swIsSessionRefusal(status, refusalCode)) {
            // The server refused the SESSION, not the work. Retain, block, and
            // stop the pass — every remaining item carries the same credential.
            await parkIfStillQueued(db, item, { blocked: 'auth' });
            authBlocked = true;
            break;
        } else if (isTransient(status)) {
            const next = { ...item, attempts: (item.attempts || 0) + 1 };
            // Park, never delete. The escape from a poison item is that it
            // stops being retried, not that the work is destroyed.
            if (next.attempts >= OUTBOX_MAX_ATTEMPTS) await parkIfStillQueued(db, next, { blocked: 'exhausted' });
            else { await parkIfStillQueued(db, next, {}); transientRemains = true; }
        } else {
            // REFUSED — terminal for THIS item (a 4xx about the payload), and
            // PARKED rather than destroyed since #923. This arm used to be
            // byte-for-byte the success arm above — idbNoteDelivered then delete,
            // with not even a counter to tell them apart — so a destroyed
            // compliance write and a delivered one left the same trace, and the
            // receipt is what suppressed the loss detector. Mirrors
            // src/lib/offline/sync.ts: the two drains share this queue and
            // NOTHING enforces the mirror, so they are kept in lockstep by hand.
            await parkIfStillQueued(db, item, { blocked: 'refused', refusedStatus: status });
        }
    }
    // Notify any open clients so their pending-count refreshes.
    const clients = await self.clients.matchAll({ includeUncontrolled: true });
    clients.forEach((c) => c.postMessage({ type: 'outbox-flushed', rateLimited, retryAfterSeconds, foreignHeld, clientTooOld }));
    if (rateLimited) throw new Error('outbox: rate limited — reschedule sync after backoff');
    if (transientRemains) throw new Error('outbox: transient failures remain — reschedule sync');
}

self.addEventListener('sync', (event) => {
    if (event.tag === FLUSH_OUTBOX_TAG) event.waitUntil(flushOutbox());
});

// Fallback trigger for browsers without Background Sync (iOS Safari): the
// page can postMessage a flush request (e.g. on regained connectivity).
self.addEventListener('message', (event) => {
    if (event.data && event.data.type === FLUSH_OUTBOX_TAG) {
        event.waitUntil ? event.waitUntil(flushOutbox()) : flushOutbox();
    }
    // Operator tapped "Update ready — refresh": activate the waiting worker
    // now. The page then reloads on the new worker's `activated` statechange
    // (or the registrar's fallback timer) and the reloaded document is
    // controlled because it is a fresh navigation — NOT because the worker
    // claims it. `clients.claim()` was removed from activate; see its
    // docblock. Only ever sent on explicit consent, so a deploy never
    // interrupts an in-flight outbox flush on its own.
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
    // Answer "which worker is actually running?" — the page cannot otherwise
    // tell, and install deliberately skips skipWaiting, so a device can run a
    // months-old worker with no upper bound and nothing measures it.
    // READ-ONLY: reports, changes nothing, and never calls skipWaiting.
    if (event.data && event.data.type === 'SW_VERSION' && event.source) {
        event.source.postMessage({ type: 'SW_VERSION', revision: SW_REVISION });
    }
});

// ── Web Push ───────────────────────────────────────────────────────────
self.addEventListener('push', (event) => {
    let payload = {};
    try {
        payload = event.data ? event.data.json() : {};
    } catch {
        payload = { title: 'Agrent', body: event.data ? event.data.text() : '' };
    }
    const title = payload.title || 'Agrent';
    const options = {
        body: payload.body || payload.message || '',
        icon: '/icon.svg',
        badge: '/icon.svg',
        tag: payload.tag || undefined,
        data: { url: payload.url || payload.linkUrl || '/' },
    };
    event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const target = (event.notification.data && event.notification.data.url) || '/';
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
            for (const client of clients) {
                if ('focus' in client) {
                    if ('navigate' in client) client.navigate(target);
                    return client.focus();
                }
            }
            return self.clients.openWindow(target);
        }),
    );
});
