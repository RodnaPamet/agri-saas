# 2026-12-03 — МЗХ documents feed for «Начало» (#3308)

Owner, 2026-12-03: show newly published МЗХ documents on the phone's «Начало».
Discovery (#3146) already finds them daily and, since #3252, analyses up to
five per run for the owner's email — but the analysis was not stored.

## Design

```
source-document-discovery (daily 05:10 UTC)
  └─ createMany per listing, every row firstSeenAt = foundAt (the run's instant)  ← new
  └─ analyseDocument(row) ─ ok ─► storeSummary(row.id, summary, now)   ← new
                                    refuses a summary naming the app
                                    SourceDocumentDiscovery.summary / .analysedAt
                          └─────► owner's email: summary + whatsNew + suggestions (unchanged)

GET /api/t/{slug}/mzh/documents?limit=1..30 (default 10)
  getTenantCtx ─► parseLimitParam(…, { max: 30, aboveMax: 'refuse' })
               ─► listMzhDocuments: baseline = false, firstSeenAt desc, id asc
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
| `src/app-layer/jobs/source-document-discovery.ts` | `storeSummary` after each successful analysis, refusing one that names the app; one `firstSeenAt` per run; `summarised` in the result and the run line |
| `src/app-layer/ai/mzh-document-analyst.ts` | the system prompt and the tool schema tell the model the summary is read by farmers |
| `src/app-layer/schemas/mzh-documents.schemas.ts` | limits, documented query, response schema (the type source) |
| `src/app-layer/usecases/mzh-documents.ts` | the read; https/host check on each link |
| `src/app/api/t/[tenantSlug]/mzh/documents/route.ts` | the route |
| `src/lib/openapi/paths/mzh-documents.paths.ts` | the documented operation, appended last |
| `src/lib/sources/mzh-listings.ts` | `MZH_SERIES` (derived), `RETIRED_MZH_SERIES` (empty), `isMzhHost` (shared by parser and feed) |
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
- **The analyst is told twice that farmers read the summary** — in the tool
  schema's field description and in one line of the system prompt, whose every
  other line frames the answer for the owner. The summary was previously
  written for the owner.
- **Asking is not the guarantee: a summary that names the app is refused.**
  `storeSummary` stores nothing for a summary matching `/agrent|агрент/i`
  (either script, since the model writes Bulgarian), logs
  `mzh-discovery.summary_refused`, and the owner still reads it in the email.
  A summary that says what Agrent uses or should add is owner advice in the
  farmers' field, and nothing else checks which of the two the model wrote
  there. The pattern deliberately leaves out «приложение»: in an МЗХ document
  that word is usually an annex («Приложение № 1»), and matching it would
  refuse honest summaries. It does not catch advice that avoids the name;
  that is what the prompt is for.
- **No backfill.** Documents beyond the five analysed per run, those found
  while no notify address was set, and everything found before this change
  keep `summary: null`, which the contract allows. Analysing them would be new
  platform spend and is a separate decision.
- **CHECK `summary IS NULL OR analysedAt IS NOT NULL`**, one direction only, so
  an "analysed, nothing usable" stamp stays expressible later.
- **No index for the read.** `WHERE baseline = false ORDER BY firstSeenAt DESC,
  id ASC LIMIT ≤30` over a table of a few hundred rows growing by a handful a
  week is a scan and a top-N sort; an index on `firstSeenAt` is the change if it
  ever grows.
- **One run, one `firstSeenAt`.** The job passes the run's instant (`opts.now`
  or the run's start) to every `createMany`, so the contract's "documents found
  in one run share it" is true. Left to `@default(now())` it was not: Prisma 7
  stamps that default itself, once per QUERY, and the job runs one `createMany`
  per listing with HTTP fetches in between, so one run's finds carried as many
  instants as listings that had something new. (The first version of this note
  credited a "transaction-stable `now()`" with the ties; Postgres never stamped
  the column.) Rows already written keep the instant their listing's insert got,
  seconds apart within a run, and are not rewritten: each listing's rows still
  share one, so only the order BETWEEN listings of such a run differs.
- **`id` ASCENDING breaks the ties, and the direction matters.** Ties are the
  normal case, and without a tie-break the order — and the ETag — could vary
  between reads. Prisma generates `cuid()` ids itself; a cuid v1 begins with its
  timestamp and a per-process counter, so a row inserted later sorts later, and
  ascending ids are the order the run inserted the rows: listing by listing in
  `MZH_LISTINGS` order, each in МЗХ's page order. The dated listings are
  newest-first (bulletins 02.12 → 25.11 → 18.11; reports 2026 → 2025), and the
  technology-card page publishes in sets (an order with six cards on one day),
  so `id DESC` — the first version — showed every multi-document batch upside
  down: bulletin №33 above №34 after a missed week. The integration suite pins
  the order on the real client with three cards from one run; if Prisma's id
  generator ever stopped growing with insertion, that assertion is what would
  say so. The pending read the email takes uses the same tie-break, so the five
  analysed are the first five the run read.
- **`limit` is refused outside 1..30, not clamped,** because the contract says
  so. The shared parser clamps by default and keeps doing so for every other
  route; this route opts in with `aboveMax: 'refuse'`, which raises the same
  `INVALID_LIMIT` code with `reason: 'out_of_range'` and `max` — a NUMBER, so it
  may appear in the Bulgarian sentence.
- **`seriesLabel` comes from `mzhDiscovery.series.*`,** the names the email
  already used, through one function for both. A missing name falls back to the
  slug (never the dotted key) and is logged by `translateFor`; a unit test
  derives the series from the registry and requires a Bulgarian name for each.
- **A retired series keeps its name (`RETIRED_MZH_SERIES`).** The feed serves
  every non-baseline row whatever its series, so a series removed from the
  registry still has documents on «Начало». The reverse check (no catalogue
  name without a series) counts retired series as registered; without that, it
  would push whoever retires a series into deleting the name and putting the raw
  slug on those documents. Empty today.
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
