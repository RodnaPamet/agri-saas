# 2026-12-03 — Cadastre lookup by identifier (#3307)

## Design

`GET /api/t/{tenantSlug}/cadastre/parcels/lookup?ids=<id>[,<id>…]` finds parcels
anywhere in Bulgaria by their cadastral identifier (`ЕКАТТЕ.масив.имот`), in the
same АГКК «Имоти (кадастър)» layer (`CADASTRE_PARCELS_URL`, spp.api.bg
CadBaseMap MapServer/2) that `GET /cadastre/parcels?bbox=` reads by viewport.
The phone's parcel map searches by number with it.

```
phone ──GET …/lookup?ids=a,b,x──▶ getTenantCtx (MECHANISATOR already refused at the Edge)
                                   parseLookupIds → 400 CADASTRE_IDS_REQUIRED / CADASTRE_TOO_MANY_IDS
                                   configured? ── no ─▶ 200 {configured:false, …, invalid}
                                   Redis MGET cadastre:parcel-lookup:v1:<id> (per id)
                                   ONE ArcGIS /query for the misses:
                                     where=upi IN ('a','b') outFields=upi,ekatte,nusetype
                                     outSR=4326 f=geojson resultRecordCount=100   (8 s, body included)
                                   readLookupPayload ── refusal ─▶ 200 {unavailable:true, features:[], notFound:[]}
                                   Redis SET per id (found 1 day, not found 1 hour)
                                ◀── 200 {configured, unavailable, features, notFound, invalid}
```

The response shape is one Zod definition (`src/lib/dto/cadastre-lookup.dto.ts`):
the route's body is `z.infer` of it, the route validates every upstream geometry
with its geometry schema, and the spec is generated from it
(`CadastreParcelLookup`, `CadastreLookupFeature`).

## Files

| File | Role |
| --- | --- |
| `src/app/api/t/[tenantSlug]/cadastre/parcels/lookup/route.ts` | the route: validation, configured, per-id cache, one upstream query, unavailable; HEAD answered 405 |
| `src/lib/geo/cadastre-parcel-lookup.ts` | pure helpers: `parseLookupIds`, `buildUpiWhereClause`, the `/query` URL, `readLookupPayload`, the cache entry |
| `src/lib/dto/cadastre-lookup.dto.ts` | the response schema and its types — the single source of truth |
| `src/lib/openapi/paths/cadastre-reports.paths.ts` | `lookupCadastreParcels`, both 400 codes documented |
| `messages/{bg,en}/app.json` | `errors.CADASTRE_IDS_REQUIRED`, `errors.CADASTRE_TOO_MANY_IDS` (`{limit}`) |
| `src/generated/openapi.json`, `src/generated/route-inventory.json`, `tests/contracts/__snapshots__/api-schemas.test.ts.snap` | regenerated |
| `tests/unit/cadastre-parcel-lookup.test.ts` | helpers, injection, payload reading, cache, the route end to end |
| `tests/unit/operator-lockdown.test.ts`, `tests/unit/operator-lockdown-enforced.test.ts` | the lookup refused to a MECHANISATOR like its siblings, at the predicate and through the real middleware |

## Decisions

- **The upstream's support for a `where` on `upi` is UNVERIFIED, so this
  change references #3307 and leaves it open.** The one permitted probe — a
  single read-only GET from a developer machine on 2026-12-03 to the layer's
  `/query` with `where=upi IN ('68134.8360.729','43298.502.517')`,
  `outFields=upi,ekatte,nusetype`, `outSR=4326`, `returnGeometry=true`,
  `resultRecordCount=5`, `f=geojson` — answered **`HTTP/2 403` from
  `nginx/1.18.0 (Ubuntu)`, a 162-byte HTML page, in 0.15 s.** Review then sent
  one GET to the layer METADATA (`MapServer/2?f=json`, no query at all) and got
  the same 403 in 0.22 s, so that machine is blocked from the whole service
  and nothing run from it can say anything about the clause. The probe ids
  were weak evidence anyway: they are synthetic, the example values of this
  repo's cadastre tests, so even an empty 200 would not have shown that `upi`
  holds ids in that form. The route is therefore built so that every upstream
  behaviour gives an honest answer, and the check that settles it — read one
  real `upi` with the bbox-shaped query, then ask for it with the lookup-shaped
  one, both from the production VM — is **#3314**, which also records whether
  production has `CADASTRE_PARCELS_URL` set at all (not looked at here: no
  production access in this change). Until it is run, a deployment whose
  upstream rejects or ignores the clause answers `unavailable` to every
  uncached lookup — honest, and invisible to anybody not reading warn logs,
  which is the #1087 shape. A merged PR body is not a tracker, so the check
  lives on an open issue rather than here.
- **Every untrustworthy answer is `unavailable`, never `notFound`.** `notFound`
  is a statement about the cadastre and the phone shows it as one. A network
  failure, a timeout, any non-2xx (the 403 above included), a body that is not
  JSON, an ArcGIS error body (ArcGIS answers many failures with HTTP 200 and
  `{ "error": … }`), a payload that is not a FeatureCollection, a truncated
  result (`exceededTransferLimit`), a requested parcel whose outline is not a
  usable polygon, and a feature whose `upi` was not asked for are all
  `unavailable: true` with `features` and `notFound` empty. The last one is the
  case a bbox query cannot have: a server that ignores the `where` returns
  arbitrary parcels, and without the check every requested id would look
  missing. So whether the layer honours, rejects or ignores the clause, the
  route never fakes a "not found".
- **An unusable outline is `unavailable`, not `notFound` (changed in review).**
  The first version dropped such a feature, logged the drop, and put an id left
  with nothing in `notFound` — cached as a negative for an hour. But the layer
  DID return that parcel, so `notFound` was a false statement, against this
  route's own rule. It is also the likeliest symptom of an answer wrong as a
  whole: coordinates outside the WGS84 range are what a server that ignored
  `outSR=4326` sends, for every parcel. So `readLookupPayload` refuses with
  `unusable-geometry`, the route logs `cadastre.lookup_unavailable` with that
  reason, and nothing is cached. The cost is that one parcel with a broken
  outline makes every lookup that includes it `unavailable`, which is the
  honest answer to a question the source cannot answer.
- **Not done: a fallback that does not need the `where`.** If the VM probe
  shows the clause is rejected or ignored, the closest correct alternative is to
  map the ЕКАТТЕ to the settlement's envelope and run the bbox query over it in
  ≤0.2° tiles, keeping the requested `upi`s. That needs a settlement envelope
  source this repo does not have, and a settlement can exceed the 3000-feature
  cap a tile query carries — so it is a separate piece of work, tracked with
  the probe on #3314, not something to guess at here.
- **The `where` clause has two layers between it and a caller.** `parseLookupIds`
  admits only `\d{5}\.\d+\.\d+` (`@/lib/cadastre/identifier`) — ASCII digits
  and dots, anchored, no `m` or `u` flag — and returns everything else in
  `invalid`. `buildUpiWhereClause` takes branded ids that only the parser mints
  and re-validates them anyway, throwing rather than quoting, because a cast can
  forge a brand. The tests send quotes (ASCII and typographic), comment markers,
  statement separators, keywords, a NUL, a newline, full-width digits and a
  double-encoded quote through a real request and assert the upstream `where`
  is exactly `upi IN ('68134.8360.729')`.
- **The builder's refusal is a 500, so the URL is built outside the fetch's
  `try`.** The first version built it inside, where the catch meant for a
  network failure caught the throw too: a programming error came back as a 200
  `unavailable` and was logged as `fetch-failed`, an upstream outage that never
  happened. `askUpstream` now builds the URL first, before the timer is armed,
  and a test hands the real builder a forged id and asserts the 500.
- **The timeout covers the body.** The bbox route clears its 8 s timer once the
  headers arrive, so an upstream that answers promptly and then stalls holds the
  request open. Here the timer is cleared only after `res.json()`; a test that
  honours `clearTimeout` fails if it is moved back.
- **Cached per id, negatives for less time.** A found parcel is cached for the
  bbox route's day. A not-found one is cached for an hour: a split or merge
  mints new identifiers, and a parcel registered today should be findable
  within the hour, while a mistyped number asked for repeatedly still reaches
  the upstream at most once an hour. A failed lookup caches nothing, and it
  also drops the cached answers of the same request: the contract pairs
  `unavailable` with empty `features` and `notFound`, so a partial answer is
  never sent. A cache entry is re-validated on read and a bad one is a miss,
  never a "not found".
- **`private, max-age=3600`, not the bbox route's `public`.** The route sits
  behind auth and no shared cache needs it. `unavailable`, unconfigured and
  nothing-looked-up answers are `no-store` so the next request asks again.
- **Validation runs before the configuration check.** A request with no ids is
  a 400 whether or not the deployment has a source, so a client bug shows up in
  a development environment that has none. When unconfigured, `invalid` is
  still filled; `features` and `notFound` are empty.
- **`invalid` echoes the input as received**, before trimming, each once —
  the phone matches it against what it sent. Blank entries are dropped, and a
  request with nothing but blanks is `CADASTRE_IDS_REQUIRED`. The limit of 20
  counts distinct VALID ids only.
- **The geometry is `POST …/parcels`'s.** The response geometry is a union over
  `PolygonGeometrySchema`'s own members, so a parcel found here can be posted
  as a parcel without reshaping. Polygon and MultiPolygon both pass through as
  АГКК returns them. A requested feature whose geometry fails the schema makes
  the whole answer `unavailable` (above), and the spec says so.
  The union is built afresh with the extended `z` rather than calling
  `.openapi()` on the imported schema: Zod 4 attaches methods per instance at
  construction, so `.openapi` exists only on schemas built after
  `extendZodWithOpenApi` ran, and the first draft failed with
  `PolygonGeometrySchema.openapi is not a function` because `geo.schemas` had
  loaded first. Load order is not something to depend on.
- **ЕКАТТЕ keeps its leading zeros.** A layer that stores it as a number has
  lost them, so a numeric value is padded back to five digits.
- **MECHANISATOR needs no new rule.** `isOperatorAllowedPath` allows no
  `/cadastre` path, so the lookup is refused at the Edge with 403
  `operator_scope` exactly as its siblings are. The predicate suite now pins
  every cadastre route, and the enforced suite drives four of them through the
  real middleware, each with an EDITOR control on the same URL.
- **HEAD is a 405 here, and the reason is not local.** Next answers a HEAD on
  a route that exports only GET by running GET in full, and the Edge read tier
  (`isApiReadRateLimited`) counts GET alone, so every GET route in the repo can
  be driven without a budget through HEAD. On most routes that costs database
  reads; on this one each request with new ids is an ArcGIS query from the
  VM's address, at a third party's expense, and an upstream block would take
  the bbox overlay down with it. The route therefore exports its own `HEAD`
  that answers 405 (`Allow: GET, OPTIONS`) without resolving a context or
  touching the cache. That is a stopgap for one route: the repo-wide change —
  counting HEAD in the read tier — is #3315, and this export can go when it
  lands. The bbox and WMS siblings have the same exposure today and are left
  to that issue rather than patched one by one.
