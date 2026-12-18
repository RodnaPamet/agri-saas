# 2026-12-13 — the lot trace shows how it reached each lot

**Commit:** `feat(inventory): trace witness paths, and which harvests were season-bounded`
on `claude/agri-trace-witness`, stacked on the season window (#3507) and the trace
completeness work (#3506). Roadmap: `docs/reasoning/ROADMAP.md`, A2. Refs #3504.

## Design

The trace lists a lot's ancestors and descendants as flat arrays plus every link the
walk read. A reviewer looking at a seed lot two levels up could not tell which harvest
put it there, or whether that harvest's parents were limited to its season — and since
#3504 only harvests recorded from 13 December 2026 are.

Three pieces, none of which adds a read:

```
recordHarvestLot      window = findInputLotsConsumedOnParcel(...)   (now BEFORE createLot)
                      createLot(attributesJson.derivationWindow = { version: 1,
                                previousHarvestAt: window.previousHarvestAt ISO | null })

walkBounded           parentLinkById: lot → the link that reached it at first visit
                      (lowest link id among the links reaching it in that level)

traceLot              node.witness = { lotIds: [root … lot], steps: [link …] }
                      step.seasonBounded = DERIVATION ? child lot carries the marker : null
```

- **The marker.** `attributesJson.derivationWindow` is written on every harvest lot the
  product mints, in the same transaction as the lot. `previousHarvestAt` is where the
  window began; `null` for a field's first harvest, or a harvest that named no field (no
  consumption could be auto-linked then). The window query moved above `createLot` so the
  lot can carry it: the query excludes this harvest's own entry, so the order changes
  nothing it finds.
- **The parent pointer.** Every link that reaches a lot in the level where it is first
  visited starts one level nearer the root, so each is a shortest parent. The walk keeps
  the lowest link id, which makes the pointer independent of the order a level read
  returns its rows. Under a WIDTH cut it is chosen among the links used.
- **The witness.** Read back from the pointers to the root, so it costs no query: every
  lot on the path is a lot the walk reached, and its `attributesJson` is already in the
  one batched lot fetch. It is ONE path, not a claim that no other exists; `edges` keeps
  every link read, and the depth/width caveats of `trace-walk.ts` apply unchanged.
- **The modal.** Each ancestor and descendant gets a "How it got here" toggle showing the
  path lot by lot with the link kind between (Derivation / Blend / Split), and a note on
  any DERIVATION step whose harvest is not season-bounded.

## Files

| File | Role |
| --- | --- |
| `src/app-layer/usecases/inventory.ts` | marker helpers; window read before the lot; witness on trace nodes |
| `src/app-layer/repositories/InventoryRepository.ts` | level reads select the link `id` |
| `src/lib/inventory/trace-walk.ts` | `parentLinkById`, lowest-id tie-break |
| `src/lib/openapi/paths/inventory.paths.ts`, `src/generated/openapi.json` | `TraceLotWitness`, `TraceWitnessStep`, optional `witness` on `TraceLotNode` |
| `src/app/t/[tenantSlug]/(app)/inventory/InventoryClient.tsx` | `WitnessPath` in the Traceability section |
| `messages/{en,bg}/app.json` | the toggle, path label, link kinds and season note |
| `tests/unit/inventory-trace-completeness.test.ts` | shortest + stable pointer, read counts, season flag, cycle |
| `tests/integration/harvest-provenance-season-window.test.ts` | product-path marker vs a seeded pre-window harvest |
| `tests/rendered/inventory-client.test.tsx` | the path and the note, desktop and phone |

## Decisions

- **No backfill.** `LotLink` is append-only and lots minted before the window really were
  not season-bounded. A missing marker reads `false`, which is the truth about them.
- **The flag reads the CHILD lot.** A DERIVATION link's child is the harvest; whether its
  parents were windowed is a property of that harvest, so the parent never decides it.
  A child lot the fetch did not return would also read `false` — "not shown bounded".
- **`null`, not `false`, for MERGE and SPLIT.** No season applies there; `false` would
  read as a warning.
- **Lowest link id, compared in code.** Postgres orders `id asc` by collation; the
  pointer compares in JS. The ids are cuids (lowercase alphanumerics), where the two
  agree, and stability under reordering is what the property needs either way.
- **Explicit `sourceLotIds` are not distinguished.** They are the caller's choice under
  either rule; the marker says the auto-linked parents were windowed.
- **Optional on the wire.** `witness` is absent on the root and from older servers; the
  modal offers no path then rather than inventing one.
