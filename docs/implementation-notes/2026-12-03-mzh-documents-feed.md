# 2026-12-03 — МЗХ documents feed for «Начало» (#3308)

Owner, 2026-12-03: show newly published МЗХ documents on the phone's «Начало».
Discovery (#3146) already finds them daily and, since #3252, analyses up to
five per run for the owner's email — but the analysis was not stored.

## Design

```
source-document-discovery (daily 05:10 UTC)
  └─ analyseDocument(row) ─ ok ─► storeSummary(row.id, summary, now)   ← new
                                    SourceDocumentDiscovery.summary / .analysedAt
                          └─────► owner's email: summary + whatsNew + suggestions (unchanged)

GET /api/t/{slug}/mzh/documents?limit=1..30 (default 10)
  getTenantCtx ─► parseLimitParam(…, { max: 30, aboveMax: 'refuse' })
               ─► listMzhDocuments: baseline = false, firstSeenAt desc, id desc
               ─► jsonWithETag({ documents: [{ id, series, seriesLabel, title,
                                               url, firstSeenAt, summary }] })
```

The response type is INFERRED from the documented zod schema
(`mzh-documents.schemas.ts`), so the served shape and the OpenAPI shape are one
declaration; the unit suite also parses the live response with that schema in
strict mode.

## Files

| File | Role |
|---|---|
| `prisma/migrations/20261203120000_mzh_document_summary/` | `summary TEXT`, `analysedAt TIMESTAMP(3)`, CHECK summary ⇒ analysedAt |
| `prisma/schema/market.prisma` | the two columns, and why nothing else of the analysis has one |
| `src/app-layer/jobs/source-document-discovery.ts` | `storeSummary` after each successful analysis; `summarised` in the result and the run line |
| `src/app-layer/ai/mzh-document-analyst.ts` | the tool schema tells the model the summary is read by farmers |
| `src/app-layer/schemas/mzh-documents.schemas.ts` | limits, documented query, response schema (the type source) |
| `src/app-layer/usecases/mzh-documents.ts` | the read; https/host check on each link |
| `src/app/api/t/[tenantSlug]/mzh/documents/route.ts` | the route |
| `src/lib/openapi/paths/mzh-documents.paths.ts` | the documented operation, appended last |
| `src/lib/sources/mzh-listings.ts` | `MZH_SERIES` (derived), `isMzhHost` (shared by parser and feed) |
| `src/lib/sources/mzh-series-label.ts` | one series-name lookup for the email and the feed |
| `src/lib/validation/query-params.ts` | opt-in `aboveMax: 'refuse'` → `INVALID_LIMIT` / `out_of_range` |
| `src/lib/auth/api-key-scope.ts` | `mzh` is a scopable family (`mzh:read`) |
| `messages/{bg,en}/app.json` | `errors.INVALID_LIMIT.out_of_range` |

## Decisions

- **Only the summary is stored.** `whatsNew` and `suggestions` are advice to the
  owner about the product; the table is now read by farmers, so they get no
  column. `storeSummary` takes a string, not the analysis, so the rest cannot
  be passed by accident; a unit test pins the write's exact keys and that the
  model has no advice-shaped column, and the integration test asserts the
  owner's text is absent from the response BYTES.
- **The summary is written as soon as the analysis returns, before the email,**
  and best-effort: it describes the document, not the email, so a failed send
  loses no summary, and a failed write still lets the email go out (logged as
  `mzh-discovery.summary_not_stored`; the run line shows `analysed` beside
  `summarised`). A retried email re-analyses and overwrites the summary with an
  equally valid one — pre-existing re-spend behaviour, not changed here.
- **Stored as plain text** (`sanitizePlainText`): a model that read a document
  we do not control wrote it, and the feed renders text. A summary that is
  only markup stores nothing rather than an empty string.
- **The analyst's tool schema now says the summary is shown to farmers** and
  must not mention Agrent. It is the one per-field instruction the model reads,
  and the summary was previously written for the owner.
- **No backfill.** Documents beyond the five analysed per run, those found
  while no notify address was set, and everything found before this change
  keep `summary: null`, which the contract allows. Analysing them would be new
  platform spend and is a separate decision.
- **CHECK `summary IS NULL OR analysedAt IS NOT NULL`**, one direction only, so
  an "analysed, nothing usable" stamp stays expressible later.
- **No index for the read.** `WHERE baseline = false ORDER BY firstSeenAt DESC,
  id DESC LIMIT ≤30` over a table of a few hundred rows growing by a handful a
  week is a scan and a top-N sort; an index on `firstSeenAt` is the change if it
  ever grows.
- **`id` breaks `firstSeenAt` ties.** One run writes its finds in one
  `createMany` under a transaction-stable `now()`, so ties are the normal case;
  without a tie-break the order — and the ETag — could vary between reads.
- **`limit` is refused outside 1..30, not clamped,** because the contract says
  so. The shared parser clamps by default and keeps doing so for every other
  route; this route opts in with `aboveMax: 'refuse'`, which raises the same
  `INVALID_LIMIT` code with `reason: 'out_of_range'` and `max` — a NUMBER, so it
  may appear in the Bulgarian sentence.
- **`seriesLabel` comes from `mzhDiscovery.series.*`,** the names the email
  already used, through one function for both. A missing name falls back to the
  slug (never the dotted key) and is logged by `translateFor`; a unit test
  derives the series from the registry and requires a Bulgarian name for each.
- **Links are served as `https` on МЗХ's own host only.** The parser restricts
  the host but keeps the page's scheme, so `http://` is upgraded; anything else
  cannot have come from the parser and is dropped with a warning. Parser and
  feed share `isMzhHost`.
- **Access: any member, no flag, no past-due gate.** National reference data;
  the past-due gate withholds the market surfaces and new records (#1325), and
  a ministry's publications are neither. A MECHANISATOR is still refused at the
  Edge (`operator_scope`) like on every farm route — that persona has one
  screen, and widening it is not this change's call.
- **`mzh` is a scopable API-key family,** like `trends` and `schemes`: no farm
  data, no spend on read, and no redistribution question (links and our own
  summary, never МЗХ's bytes) — unlike `ortho`.
