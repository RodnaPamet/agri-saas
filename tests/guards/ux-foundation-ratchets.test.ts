/**
 * UX foundation ratchets — Epic 64 (form system + EmptyState + ConfirmDialog
 * + Breadcrumbs).
 *
 * Each ratchet locks in a quantitative invariant the bundle established
 * so a future PR can't silently regress it without a code-review
 * conversation.
 *
 * Concretely:
 *   1. The shared <FormField> + react-hook-form + zodResolver pattern
 *      is wired in NewPracticeModal — the canonical reference form. A
 *      future "simplify" PR can't quietly drop RHF without bumping the
 *      reference count here in the same diff.
 *   2. window.confirm() across the tenant `/t/[tenantSlug]/(app)`
 *      surface has a hard ceiling. Each migration to <ConfirmDialog>
 *      drops the count; the ratchet resists the count creeping back up.
 *   3. <Breadcrumbs> is integrated into a known set of representative
 *      pages (list / detail / admin). Removing one of those without
 *      bumping the floor count fails CI.
 *   4. <EmptyState> adoption beyond the 3 pre-existing tenant pages
 *      is locked in (so the ad-hoc empty-state pattern doesn't return).
 */

import * as fs from 'fs';
import * as path from 'path';
import { blankNonCode } from '../helpers/blank-non-code';

const REPO = path.resolve(__dirname, '../..');
const TENANT_APP = path.join(REPO, 'src/app/t/[tenantSlug]/(app)');

function read(p: string): string {
    return fs.readFileSync(p, 'utf-8');
}

function walk(dir: string, results: string[] = []): string[] {
    if (!fs.existsSync(dir)) {
        throw new Error(`scan root does not exist: ${dir} — a renamed root would scan zero files and pass (#875)`);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(full, results);
        } else if (
            entry.name.endsWith('.tsx') ||
            entry.name.endsWith('.ts')
        ) {
            results.push(full);
        }
    }
    return results;
}

// ─── 1. RHF + FormField reference form ────────────────────────────────

describe('Epic 64 — react-hook-form reference form', () => {
    // The reference form was `practices/NewPracticeModal.tsx` until GRC
    // teardown phase 2 deleted it. `ContractFormModal` inherits the role:
    // it is the richest surviving zodResolver + Controller form, and the
    // shape the next form should be modelled on.
    const REFERENCE_FORM = path.join(
        TENANT_APP,
        'grain/contracts/ContractFormModal.tsx',
    );

    it('uses zodResolver + useForm + Controller in ContractFormModal', () => {
        const src = read(REFERENCE_FORM);
        expect(src).toMatch(/from\s+['"]react-hook-form['"]/);
        expect(src).toMatch(/from\s+['"]@hookform\/resolvers\/zod['"]/);
        expect(src).toMatch(/\buseForm\s*</);
        expect(src).toMatch(/\bzodResolver\s*\(/);
        expect(src).toMatch(/\bController\b/);
    });

    it('keeps its stable field / action ids', () => {
        // Unlike the practices modal this replaces, no E2E spec targets
        // these ids YET — the assertion pins them so a rename has to be
        // deliberate, and so the ids are there when a spec wants them.
        const src = read(REFERENCE_FORM);
        const ids = [
            'contract-key-input',
            'contract-counterparty-input',
            'contract-commodity-input',
            'contract-season-input',
            'contract-price-input',
            'contract-currency-input',
            'contract-status-input',
            'save-contract-btn',
            'contract-cancel-btn',
            'contract-form-error',
        ];
        for (const id of ids) {
            expect(src).toMatch(new RegExp(`id=['"]${id}['"]`));
        }
    });
});

// ─── 2. window.confirm() ceiling ───────────────────────────────────

describe('Epic 64 — window.confirm() ceiling', () => {
    // Snapshot from this PR — 11 native-confirm sites left after the
    // first migration wave (api-keys, scim, sso, security/mfa). The
    // ceiling stops a future PR from silently re-introducing one
    // without migrating to <ConfirmDialog> in the same diff.
    //
    // Modal-form P3 (2026-05-24) bumped the ceiling 11 → 15 to absorb
    // four new unsaved-changes guards (`NewPolicyModal`, `NewTaskModal`,
    // `NewVendorModal`, `EditAssetModal`). Native `confirm()` is the
    // right primitive here because the close handler must
    // SYNCHRONOUSLY decide whether to surrender the modal — the
    // async `<ConfirmDialog>` shape would require deferring the
    // close until the user's choice resolves, a different practice-
    // flow contract. Migrating to ConfirmDialog is a separate epic.
    //
    // Modal-form follow-up (2026-05-24) bumped 15 → 17 — `NewAssetModal`
    // and `NewAuditModal` closed the create-flow gaps the original P2
    // missed (assets-create + audits-create were inline `showForm`
    // patterns; the original P2 scoped only assets-EDIT). Same
    // sync-close rationale as the four sites above.
    //
    // Tasks-tab Phase 2 (2026-06-03) bumped 17 → 18 for the row-level
    // task edit surface (opened from the Tasks list + every
    // practice/asset/risk Tasks tab). That surface is now
    // `<TaskDetailSheet>` (a right-side Sheet that replaced the earlier
    // EditTaskModal); it carries the SAME unsaved-changes discard guard
    // as `NewTaskModal` — a synchronous `window.confirm` on close so a
    // mis-click can't silently drop typed edits. The modal→sheet swap
    // leaves the count unchanged (one confirm out, one in).
    //
    // Field Journal (2026-06-14) bumped 18 → 19 for the
    // `JournalEntryModal` create/edit surface. It carries the SAME
    // unsaved-changes discard guard as `NewAssetModal` / `NewTaskModal`
    // — a synchronous `window.confirm` on close so a mis-click can't
    // silently drop a typed entry (title, TipTap notes, quantity rows).
    // Same sync-close rationale as the sites above.
    //
    // Knowledge Base (2026-06-14) bumped 19 → 20 for the
    // `NewArticleModal` create surface. It carries the SAME
    // unsaved-changes discard guard as `NewPolicyModal` (its twin) —
    // a synchronous `window.confirm` on close so a mis-click can't
    // silently drop a typed draft (title, category, summary, TipTap
    // content). Same sync-close rationale as the sites above.
    //
    // Certification Schemes (2026-06-15) bumped 20 → 21 for the
    // `NewSchemeModal` create surface. It carries the SAME
    // unsaved-changes discard guard as `NewPolicyModal` / `NewArticleModal`
    // — a synchronous `window.confirm` on close so a mis-click can't
    // silently drop a typed scheme (name, key, requirement rows). Same
    // sync-close rationale as the sites above.
    //
    // GRC teardown phase 2 lowered 21 → 13. The confirm sites on the
    // deleted GRC create/edit modals (NewPolicyModal, NewVendorModal,
    // NewAuditModal, TaskDetailSheet, NewSchemeModal's GRC siblings)
    // went with their pages. This is a deletion, not a migration — but
    // leaving the ceiling at 21 would bank 8 slots of unearned headroom,
    // which is exactly what a one-way-down ratchet exists to prevent.
    //
    // To LOWER this number further: migrate one or more remaining sites
    // and bump the constant down. Don't lower without a real migration.
    //
    // #2209 lowered 13 -> 0. Every remaining site was migrated, and they
    // split into three kinds rather than the one this ratchet's name implies:
    //
    //   • 6 UNSAVED-CHANGES guards on modal close. These needed no dialog of
    //     their own — `Modal` has an `isDirty` prop that renders the design
    //     system's `<Confirm>` («Отхвърляне на промените?») as a sibling of
    //     the surface, and six other components were already using it. The
    //     migration was to pass the prop and delete the bespoke branch.
    //   • 6 destructive or state-changing ACTIONS (three session revocations,
    //     member deactivate, session revoke, canvas restore) -> ConfirmDialog
    //     with the existing prose as the description.
    //   • 1 job runner -> ConfirmDialog, `tone="info"`, which
    //     `confirm-dialog.tsx` names for exactly this case.
    //
    // ## The scan root widened with it, and that is the load-bearing half
    //
    // This counted `src/app/t/[tenantSlug]/(app)` only. One of the 13 lived
    // in `src/components/processes/CanvasHistorySidebar.tsx` and was
    // therefore NEVER GRADED — it was found by grepping `src/`, not by this
    // ratchet. A ceiling of 0 over a root that excludes shared components
    // would be `a-gate-narrow-enough-to-always-pass`: the next
    // `window.confirm` written in `src/components` would not reddened it.
    //
    // THAT FILE IS GONE — retired with «Процеси» — and the widened root
    // STAYS. The reason survives its example: the next `window.confirm` in
    // `src/components` is as ungraded-by-the-narrow-root as that one was, and
    // narrowing this back because the original instance no longer exists
    // would restore the blind spot rather than clean up after it.
    //
    // So the root is now `src/`, and the number is 0 under BOTH roots —
    // measured before the widening, so this is not a ceiling fitted to
    // whatever the wider scan happened to find.
    const CONFIRM_CALL_CEILING = 0;
    /** `src/`, not the tenant app — see the note above. */
    const CONFIRM_SCAN_ROOT = path.join(REPO, 'src');

    it(`has at most ${CONFIRM_CALL_CEILING} native-confirm call sites under src/`, () => {
        const offenders: string[] = [];
        const scanned = walk(CONFIRM_SCAN_ROOT);
        // The denominator. `walk` already refuses a missing root (#875), but
        // a root that EXISTS and yields almost nothing would pass a ceiling
        // of 0 just as quietly.
        expect(scanned.length).toBeGreaterThan(1500);
        for (const file of scanned) {
            const src = read(file);
            // Comments AND strings. Comments so a doc-comment mention does not
            // count — that part was always here. `strings: true` added with
            // #2224's sibling ceiling below, which found the reason: the
            // default leaves string literals intact, so a `confirm(` quoted in
            // any description or fixture string would count as a call site.
            // Nothing does today; the subject is a CALL SHAPE either way, and
            // the helper's docblock prescribes the option for that.
            const stripped = blankNonCode(src, { strings: true });
            // Match BOTH bare `confirm(` (the global) and `window.confirm(`
            // — the second is what people write when their linter complains
            // about implicit globals.
            const bare =
                stripped.match(/(?<![\w.])confirm\s*\(/g) ?? [];
            const windowed =
                stripped.match(/\bwindow\.confirm\s*\(/g) ?? [];
            const total = bare.length + windowed.length;
            if (total > 0) {
                offenders.push(`${path.relative(REPO, file)}:${total}`);
            }
        }
        const total = offenders.reduce(
            (n, line) => n + Number(line.split(':').pop()),
            0,
        );
        if (total > CONFIRM_CALL_CEILING) {
            throw new Error(
                `Found ${total} native-confirm call sites — over the ceiling of ${CONFIRM_CALL_CEILING}. Migrate to <ConfirmDialog>:\n  ` +
                    offenders.join('\n  ') +
                    '\n\nIf the rise is intentional and the ceiling needs to lift, document why in the PR description.',
            );
        }
    });

    /**
     * The same ratchet for `alert()` (#2224), which #2226's sibling issue
     * proposed and #2209 deliberately left out of scope.
     *
     * `confirm()` asks a question before an action; `alert()` reports a RESULT
     * afterwards. That is why they were separate pieces of work — there is no
     * drop-in replacement for the second, because what replaces it depends on
     * what the result IS. But they are the same anti-pattern in CLAUDE.md's
     * terms: both block the main thread, neither can be translated beyond its
     * button label, and on a phone both render as browser chrome.
     *
     * Three calls existed. The issue said six; that count came from a grep
     * that stripped neither comments nor string literals, and one of its hits
     * was `<script>alert(1)</script>` inside an XSS example in the OpenAPI
     * prose. Stripping both gives three, all now converted — so this starts at
     * 0 rather than ratcheting down from a wrong number.
     */
    const ALERT_CALL_CEILING = 0;

    it(`has at most ${ALERT_CALL_CEILING} native-alert call sites under src/`, () => {
        const offenders: string[] = [];
        const scanned = walk(CONFIRM_SCAN_ROOT);
        expect(scanned.length).toBeGreaterThan(1500);
        for (const file of scanned) {
            // `{ strings: true }`, which is NOT the default — `blankNonCode`
            // blanks comments only unless asked. Without it this counted
            // `<script>alert(1)</script>` from an XSS example inside an
            // OpenAPI description string in `tasks.paths.ts`, which is
            // documentation prose, not a call.
            //
            // The helper's own docblock prescribes the option for exactly this:
            // "On for a guard looking for code structure — an object literal,
            // a call shape". A call shape is what this looks for.
            const stripped = blankNonCode(read(file), { strings: true });
            const bare = stripped.match(/(?<![\w.])alert\s*\(/g) ?? [];
            const windowed = stripped.match(/\bwindow\.alert\s*\(/g) ?? [];
            const total = bare.length + windowed.length;
            if (total > 0) offenders.push(`${path.relative(REPO, file)}:${total}`);
        }
        const total = offenders.reduce((n, line) => n + Number(line.split(':').pop()), 0);
        if (total > ALERT_CALL_CEILING) {
            throw new Error(
                `Found ${total} native-alert call sites — over the ceiling of ${ALERT_CALL_CEILING}. Report results with a toast or an InlineNotice:\n  ` +
                    offenders.join('\n  '),
            );
        }
    });
});

// ─── 3. Breadcrumbs adoption floor ───────────────────────────────

describe('Epic 64 — breadcrumbs adoption floor', () => {
    // Snapshot at landing — 3 pages integrate Breadcrumbs:
    //   - practices list (PracticesClient via EntityListPage.header.breadcrumbs)
    //   - practices detail (via EntityDetailLayout.breadcrumbs)
    //   - admin/api-keys (freestanding <Breadcrumbs>)
    const BREADCRUMB_FLOOR = 3;

    it('at least the floor of pages use Breadcrumbs', () => {
        const breadcrumbRe = /['"]@\/components\/ui\/breadcrumbs['"]/;
        const headerBreadcrumbsRe = /breadcrumbs:\s*\[/;
        const breadcrumbsPropRe = /\bbreadcrumbs=\{/;
        let count = 0;
        for (const file of walk(TENANT_APP)) {
            const src = read(file);
            // Either uses the primitive directly OR passes breadcrumbs
            // through a layout shell prop.
            if (
                breadcrumbRe.test(src) ||
                headerBreadcrumbsRe.test(src) ||
                breadcrumbsPropRe.test(src)
            ) {
                count++;
            }
        }
        expect(count).toBeGreaterThanOrEqual(BREADCRUMB_FLOOR);
    });

    it('layout shells expose a breadcrumbs prop', () => {
        const list = read(
            path.join(REPO, 'src/components/layout/EntityListPage.tsx'),
        );
        expect(list).toMatch(/breadcrumbs\?\:\s*ReadonlyArray<BreadcrumbItem>/);
        const detail = read(
            path.join(REPO, 'src/components/layout/EntityDetailLayout.tsx'),
        );
        expect(detail).toMatch(/breadcrumbs\?\:\s*ReadonlyArray<BreadcrumbItem>/);
    });
});

// ─── 4. EmptyState adoption floor ───────────────────────────────

describe('Epic 64 — EmptyState adoption floor', () => {
    // Snapshot at landing — at least these tenant pages import
    // <EmptyState>. Lock the count to resist future regression where
    // someone re-introduces an ad-hoc empty paragraph in a glass-card.
    const EMPTYSTATE_TENANT_FLOOR = 6;

    it('at least the floor of tenant pages import EmptyState', () => {
        const importRe = /['"]@\/components\/ui\/empty-state['"]/;
        let count = 0;
        for (const file of walk(TENANT_APP)) {
            const src = read(file);
            if (importRe.test(src)) count++;
        }
        expect(count).toBeGreaterThanOrEqual(EMPTYSTATE_TENANT_FLOOR);
    });

    it('the top-level EmptyState exposes the v2 surface (variants + actions)', () => {
        const src = read(
            path.join(REPO, 'src/components/ui/empty-state.tsx'),
        );
        expect(src).toMatch(/EmptyStateVariant\s*=/);
        expect(src).toMatch(/primaryAction\?:\s*EmptyStateAction/);
        expect(src).toMatch(/secondaryAction\?:\s*EmptyStateAction/);
        expect(src).toMatch(/no-records|no-results|missing-prereqs/);
    });

    it('table-empty-state composes the top-level EmptyState (no parallel implementation)', () => {
        const src = read(
            path.join(REPO, 'src/components/ui/table/table-empty-state.tsx'),
        );
        expect(src).toMatch(/from\s+['"]\.\.\/empty-state['"]/);
        expect(src).toMatch(/<EmptyState\b/);
    });
});

// ─── 5. ConfirmDialog top-level alias ────────────────────────────

describe('Epic 64 — ConfirmDialog top-level alias', () => {
    it('exports a discoverable ConfirmDialog from src/components/ui', () => {
        const src = read(
            path.join(REPO, 'src/components/ui/confirm-dialog.tsx'),
        );
        expect(src).toMatch(/export\s+const\s+ConfirmDialog\s*=\s*Modal\.Confirm/);
        expect(src).toMatch(/export\s+type\s*\{\s*ConfirmModalProps\s+as\s+ConfirmDialogProps/);
    });
});
