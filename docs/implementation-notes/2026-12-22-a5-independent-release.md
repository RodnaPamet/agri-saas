# 2026-12-22 — A5: each feature released and rolled back on its own

**Commit:** see the pull request (reasoning roadmap A5, `docs/reasoning/ROADMAP.md`).

## Design

The reasoning roadmap's last item asked for each feature to ship behind its own control, through a pilot, with a
separate release decision. By the time it was reached both features were already live for every farm, so the
owner's decisions of 2026-12-22 turn it into four things: a runtime off-switch for the vector branch, a signal
when a lot trace is cut, recovery checks in tests and a VM scratch run, and read-only production counts in place
of a pilot.

- **Vector rollback is a flag.** `ai.keyword-only-retrieval` (`src/lib/feature-flag-keys.ts`). ON, `retrieve()`
  takes the same path as with no embedding backend configured: no cache read, no spend check, no embed call, the
  keyword branch alone, one info line per process. It is asked only when a backend is configured, resolved with
  no user (a deployment-wide switch: a row with cohorts reads off, and no cohort query is paid per question), and
  a lookup that throws reads off, so a broken flag table cannot change how every question is ranked. No row
  means vectors on, the live state, so the key is in `DELIBERATELY_ROWLESS_FLAG_KEYS`. The recall eval asks the
  same `keywordOnlyFlagOn()`, so it labels the branch `retrieve()` really runs.
- **A cut trace is said.** `traceLot` writes `lot trace cut` (lot id and each direction's reasons) once per cut
  trace and counts `inventory.trace.truncated` once per cut direction (`recordTraceTruncated`, direction and
  reason only). The response already carried `completeness`; this is the operator's half. The VM runs no
  metrics pipeline, so the log line is what can be read there.
- **Recovery is tested against Postgres.** `tests/integration/a5-recovery.test.ts`: a trace is a read (the
  tenant's inventory rows hash identically and no audit row is written); the INVENTORY module switches the trace
  off and on with the ledger untouched; a model outage gives an error, never an answer, and a high-stakes
  question with no sources is refused and audited; the keyword-only flag reads the same set as an embedder
  outage without calling the embedder; another tenant reads none of the first one's chunks or lots; and both
  chains (audit and stock) verify afterwards.

## Found on the way

The recovery test's last two checks failed on main, and both are fixed here.

1. **Every advisor refusal and escalation audit row was lost.** `auditAdvisoryEvent` hands `logEvent` the global
   client. Since #1223 `logEvent` writes every row on the caller's transaction, a best-effort row inside a
   SAVEPOINT, and Postgres refuses a SAVEPOINT outside a transaction block (25P01). The failure was swallowed as
   best-effort and reported only as `audit.write_failed`. Eight other call sites, in five files, pass the global
   client too (the sessions route and the session-security usecase, the MFA challenge, both key rotations). `logEvent` now writes on the caller's
   transaction only when it was given one, recognised by the absence of `$transaction`, which an interactive
   transaction client does not carry; the global client gets the writer's own transaction, as before #1223.
   **Correction, 2026-12-24:** the installed Prisma 7.10 does leave `$transaction` on a transaction client, so that
   check was true for every client and every row took the global-client arm (a nested transaction, still on the
   caller's connection). `logEventStandalone` replaces it: `2026-12-24-audit-hashes-what-it-stores.md`.
2. **Every stock change wrote an audit row that failed chain verification.** The audit extension's diff stored a
   Decimal (`InventoryLot.quantityOnHand`) as decimal.js internals, `{"d":"[Array len=1]","e":1,"s":1}`, and the
   row's hash did not recompute (`verifyTenantChain`: `hash_mismatch`). `redactSensitiveFields` now stores a
   Decimal as its exact string, recognised by its `Symbol.toStringTag`, so the module needs no Prisma import.
   Rows already written are immutable and keep their break; a verifier reading a tenant with stock changes from
   before this fix will report them.

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/rag/retrieve.ts` | the keyword-only flag check and its once-per-process note |
| `src/lib/feature-flag-keys.ts` | the key, referenced and deliberately rowless |
| `scripts/ai/eval/retrieval-recall.ts` | labels a run keyword-only while the flag is on |
| `src/app-layer/usecases/inventory.ts` | `reportTraceCut` |
| `src/lib/observability/metrics.ts`, `index.ts` | `recordTraceTruncated` |
| `src/app-layer/events/audit.ts` | a global client gets its own transaction |
| `src/lib/audit-redact.ts` | a Decimal is stored as its string |
| `CLAUDE.md`, `deploy/env.prod.example` | the rollback is the flag, not an env edit |
| `tests/integration/a5-recovery.test.ts` | the recovery checks |
| `tests/unit/rag-retrieve.test.ts`, `eval-retrieval-recall.test.ts`, `inventory-trace-completeness.test.ts`, `log-event-global-client.test.ts`, `audit-redact.test.ts` | unit coverage of each change |

## Decisions

- The flag is asked after `embeddingBackendConfigured()`: with nothing configured there is nothing to roll back,
  and the unconfigured path keeps its existing note.
- The trace keeps no switch of its own. Its fields are additive; the INVENTORY module and a revert are its
  rollback, and the recovery test shows the module switch touches no ledger row.
  **Correction, 2026-12-25:** a revert is the only rollback aimed at the trace. The INVENTORY module does turn it
  off, and with it the farm's stock list, receipts and adjustments, so it is no way to undo the trace alone.
- The `logEvent` fix decides by the client's shape rather than by a new parameter, so every call site keeps its
  signature and the nine that pass the global client are fixed without editing them.
- A model outage on the live path is an error, not a refusal: `askKnowledgeBase` throws before the safety guard
  sees an answer. That is the safe direction (nothing unsupported is said) and is recorded rather than changed.

## The drill and the counts (after merge)

**VM scratch drill.** It ran on the agrent VM against its own Postgres, Redis and TEI, with TEI at production's digest and revision and the production app image. Each step asked 6 questions, and the scratch Redis was flushed between steps so that no step could be answered from the embedding or answer cache. The first run without the flush was discarded for exactly that reason.

| Step | Result |
|---|---|
| Baseline (hybrid) | 6 TEI requests |
| `ai.keyword-only-retrieval` on | 0 TEI requests; the note written once |
| Flag off again | vectors back (6 TEI requests) |
| TEI paused | each question keyword-only after about 3 s; 6 fallbacks |
| `ai.advisor-routing` on | every answer through the advisor, with its disclaimer |
| Routing off | every answer through the knowledge base |
| Answer model unreachable | an error for all 6; no answer |

Cleanup left no containers, networks or directory behind. Production TEI stayed healthy with no restart, and `readyz` returned 200. The drill's high-stakes question found sources, so the refusal path is shown by the integration test alone.

**Production counts** (read-only, 2026-12-22):
- AuditLog: no `AI_ADVISORY_*` row, and no `InventoryLot` row carrying Decimal internals.
- Inventory: one lot, no lot links, no stock transactions.
- AI use: no knowledge-base answer in `AiUsageEvent`. The only recorded use is the assistant chat (117 events) and its memory extraction (34), on one farm.
- The app log covered only minutes, because the container had just restarted.

So neither defect has cost anything in production yet, and no pilot has happened in any form.
