# 2026-12-17 — a lot's trace as a page of its own, with its evidence labelled

**Commit:** `feat(inventory): trace evidence view — a read-only, linkable lot trace (A3)`
on `claude/agri-trace-evidence`, stacked on the witness paths (#3508). Roadmap:
`docs/reasoning/ROADMAP.md`, A3.

## Design

The lot modal's «Проследимост» section shows a lot's genealogy as three stacked groups,
collapsed until asked for, inside a dialog that closes when you navigate. A recall is
worked from something you can link to, print and keep open beside a phone call, and it
has to say — in words, every time — how much of the genealogy it can vouch for.

```
/t/{slug}/inventory/lots/{lotId}/trace       page.tsx (server)
    getTenantCtx + requireModule('INVENTORY')
    → TraceEvidenceClient                    useTenantSWR('/inventory/lots/{id}/trace')
        EntityDetailLayout                    breadcrumbs: Табло › Складова наличност › Проследяване
          "How much of the trace was read"    one sentence per direction: complete / cut + bound / unknown
                                              "a witness is one path" (when any witness exists)
                                              what "not season-bounded" means (when any step is)
          Derived from   DataTable            lot · product · steps away · link · how it got here
          Produced       DataTable            (same columns; a cut direction gets a not-reached line)
```

No new API and no new read: the page calls the route the modal calls, and the modal
gains one link («Open full trace», `#lot-open-full-trace`), which is what makes the
page reachable (`pages-are-reachable`).

## Files

| File | Role |
|---|---|
| `src/app/t/[tenantSlug]/(app)/inventory/lots/[lotId]/trace/page.tsx` | Server shell: tenant context, INVENTORY module gate. |
| `…/trace/TraceEvidenceClient.tsx` | The page: fetch, layout, completeness statements, two sub-tables, the witness path cell. |
| `src/app/t/[tenantSlug]/(app)/inventory/InventoryClient.tsx` | The link from the modal's Traceability section. |
| `messages/{en,bg}/app.json` | 19 `inventory.*` keys, both languages. |
| `src/lib/nav/page-segregation.ts`, `canonical-parents.ts` | The route is a SUBPAGE whose parent is `/inventory`. |
| `tests/guards/list-page-shell-coverage.test.ts` | Exemption: a detail page with two sub-tables. |
| `tests/guards/entity-detail-layout-coverage.test.ts`, `entity-detail-shell-coverage.test.ts` | Registered as adopted (the client mounts `<EntityDetailLayout>`; its `meta` is a `<MetaStrip>`). |
| `tests/guards/filter-toolbar-coverage.test.ts`, `columns-dropdown-coverage.test.ts` | Exempt: fixed-scope recall sub-tables — a filter or a column gear would hide evidence. |
| `tests/guards/rendered-coverage-floor.test.ts` | Rendered floor 278 → 279, E2E floor 65 → 66, for the suites this change adds. |
| `src/lib/assistant/generated/page-routes.ts` | Regenerated (`npm run page-routes:generate`). |
| `tests/rendered/inventory-trace-evidence.test.tsx` | Every label, on a desktop AND on a phone. |
| `tests/e2e/ag-inventory-trace-evidence.spec.ts` | Seeds a genealogy, opens the page from the modal, checks the labels. |

## Decisions

- **Three completeness states, never two.** `completeness` is absent from a server that
  predates it. The modal's cut note renders nothing in that case, which is right for a
  note; a page whose job is to state how much it can vouch for has to say "unknown"
  instead, or silence reads as complete. Complete is stated too, so the absence of a
  warning is never the only signal.
- **The "not reached" line sits above the table it qualifies**, and only in a cut
  direction. The bound that cut it is named in the completeness sentence, reusing the
  modal's `traceCutDepth` / `traceCutWidth` wording so the two surfaces cannot word a cut
  differently.
- **The season label sits on the step, not on the lot.** A lot two levels up can be
  reached through one bounded and one unbounded step; the label belongs where the doubt
  is. A sentence under the completeness section says what the label means, shown only
  when some step carries it.
- **The path is always shown, not toggled.** In the modal "How it got here" is a button
  per lot. Here it is a column, because a phone renders the table as cards and a card is
  one tap target — a nested button would be an interactive-in-interactive trap
  (`MobileCardList`'s rule). Every column a label lives in carries `meta.mobileCard`, so
  nothing the page owes a recall is dropped on a phone.
- **"Steps away" reads `depth`, then the witness length, then "—".** Both are absent
  from the oldest servers; a missing distance is shown as missing, never as 0.
- **The page gates the module itself.** The inventory list page has no module layout;
  adding one to the route group would have changed that page's behaviour in a change
  that is about this one.
- **The modal keeps its own copy of the contract types.** Sharing them would mean the
  modal importing from a page directory or both moving to `src/lib`; neither is worth it
  for an unchanged contract, and the rendered suites pin both readers to it.
- **The E2E seeds links through Prisma and does not seed a cut.** No API records a
  genealogy link on its own, and a cut needs 13 levels or 501 links at one level; the cut
  labels are held by the rendered suite on both viewports.
