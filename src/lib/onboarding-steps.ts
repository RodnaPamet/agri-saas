/**
 * Centralised step definitions for the Driver.js-based product
 * tour.
 *
 * Each step pairs a STABLE anchor (sidebar `data-testid` slug or
 * a documented page-level `#id`) with a concise body. The tour
 * code (`<OnboardingTour>`) is a thin wrapper that hands these
 * to driver.js's API — adding/editing/removing a step is a
 * one-place change.
 *
 * Stability rules:
 *   - Only target IDs / data-testids that already exist in the
 *     codebase and have a documented purpose. The discovery
 *     pass for this file enumerated them; never invent new
 *     anchors here without adding them to the page first.
 *   - Every step MUST be safe to skip. If the target element is
 *     not on the current page (e.g. the user opens a tour from
 *     a route that doesn't contain the anchor), the runner
 *     filters the step out before driver.js sees it.
 *   - The texts are message keys (`onboardingTour`), so the tour is
 *     in the reader's language.
 *
 * Tone: short, present-tense, action-oriented. The audience is
 * a tenant operator on their first login — they have ~15
 * seconds of patience, not 5 minutes.
 *
 * This system is INTENTIONALLY separate from the existing
 * `<OnboardingWizard>` (tenant initial-setup wizard at
 * `src/components/onboarding/OnboardingWizard.tsx`), which is a
 * different concept (DB-backed multi-step config flow). The
 * structural ratchet at
 * `tests/unit/onboarding-tour-structural.test.ts` locks the
 * separation so future refactors can't conflate them.
 */

// ─── Public types ──────────────────────────────────────────────────────

export interface OnboardingStep {
    /** Stable id — used for analytics + per-step skip tracing. */
    id: string;
    /**
     * CSS selector for the highlighted element. `null` means the
     * step is centred ("welcome" / "tour complete" cards). Give the
     * sidebar item AND the phone's bottom tab: the one on screen is
     * the one that is pointed at.
     */
    selector: string | null;
    /** The sidebar group it sits in, pointed at while that group is folded. */
    group?: 'govern' | 'manage';
    /** Its texts are `onboardingTour.<textKey>.title` and `.body`. */
    textKey:
        | 'welcome'
        | 'dashboard'
        | 'journal'
        | 'map'
        | 'tasks'
        | 'inventory'
        | 'knowledge'
        | 'search'
        | 'done';
    /** Side of the target the popover should appear on. */
    side?: 'top' | 'bottom' | 'left' | 'right';
    /** Explains a keyboard shortcut, so it is left out on a touch screen. */
    keyboardOnly?: boolean;
}

// ─── Default tour ──────────────────────────────────────────────────────

const nav = (slug: string) =>
    `[data-testid="nav-${slug}"], [data-testid="bottom-tab-${slug}"]`;

/**
 * The first-login tour. A step whose anchor is not on screen (a module that is
 * off, a sidebar item with no tab on a phone) is left out by
 * `filterStepsForCurrentPage`.
 */
export const DEFAULT_TOUR_STEPS: ReadonlyArray<OnboardingStep> = [
    { id: 'welcome', selector: null, textKey: 'welcome' },
    { id: 'sidebar.dashboard', selector: nav('dashboard'), textKey: 'dashboard', side: 'right' },
    { id: 'sidebar.journal', selector: nav('journal'), textKey: 'journal', side: 'right', group: 'govern' },
    { id: 'sidebar.locations', selector: nav('locations'), textKey: 'map', side: 'right', group: 'govern' },
    { id: 'sidebar.farm-tasks', selector: nav('farm-tasks'), textKey: 'tasks', side: 'right', group: 'govern' },
    { id: 'sidebar.inventory', selector: nav('inventory'), textKey: 'inventory', side: 'right', group: 'govern' },
    { id: 'sidebar.knowledge', selector: nav('knowledge'), textKey: 'knowledge', side: 'right', group: 'manage' },
    { id: 'tip.command-palette', selector: null, textKey: 'search', keyboardOnly: true },
    { id: 'tour-complete', selector: null, textKey: 'done' },
];

// ─── Persistence — completion / dismissal tracking ────────────────────

/**
 * localStorage key for the tour-completion flag. Per-user
 * persistence (the key includes the user id) so two operators
 * sharing a browser don't trigger the auto-tour for each other.
 */
export function tourCompletionKey(userId: string): string {
    return `inflect:onboarding-tour:completed:${userId}`;
}

/**
 * The completion blob is intentionally narrow — the only state
 * worth persisting is "the user has seen the tour at least once
 * and either finished or dismissed it." Anything richer (last
 * step viewed, total seconds spent) belongs in analytics, not
 * localStorage.
 */
export interface TourCompletionRecord {
    /** Schema version; lets us migrate without a hard reset. */
    version: 1;
    /** ms since epoch the user finished or dismissed. */
    at: number;
    /** Why the tour ended — `'finished'` (clicked Done) or `'skipped'`. */
    via: 'finished' | 'skipped';
}

export function makeCompletionRecord(via: TourCompletionRecord['via']): TourCompletionRecord {
    return { version: 1, at: Date.now(), via };
}

/**
 * Defensive load. Any non-conforming blob (older version,
 * tampered data, partial fields) reads as "not completed" so
 * the auto-trigger fires once and the user gets a clean run.
 */
export function isTourCompleted(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const v = raw as Partial<TourCompletionRecord>;
    if (v.version !== 1) return false;
    if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return false;
    if (v.via !== 'finished' && v.via !== 'skipped') return false;
    return true;
}

// ─── Filtering — drop steps whose anchor isn't on the page ────────────

/**
 * The steps that can be shown here: centred ones, and those whose anchor
 * `findAnchor` returns. On a touch screen the keyboard ones are left out.
 */
export function filterStepsForCurrentPage(
    steps: ReadonlyArray<OnboardingStep>,
    findAnchor: (step: OnboardingStep) => Element | null,
    touch = false,
): OnboardingStep[] {
    return steps.filter((step) => {
        if (touch && step.keyboardOnly) return false;
        if (step.selector === null) return true;
        return findAnchor(step) !== null;
    });
}

/**
 * The anchor that is on screen. The sidebar stays in the page on a phone,
 * hidden, and pointing at it lights up an empty corner.
 */
export function visibleAnchor(step: OnboardingStep): Element | null {
    const onScreen = (selector: string) =>
        [...document.querySelectorAll(selector)].find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth;
        });
    return (
        (step.selector && onScreen(step.selector)) ||
        (step.group && onScreen(`[data-testid="nav-group-${step.group}"]`)) ||
        null
    );
}

// ─── Guided first-run flow (feat/delight-onboarding) ────────────────────
//
// A brand-new farmer lands on a near-empty dashboard. This flow gives them
// two concrete next steps — "map your first field → log your first job" —
// surfaced as a dashboard progress ring that DISAPPEARS once the operation
// is set up. It is deliberately distinct from both the Driver.js product
// tour above (a sidebar walkthrough) and the DB-backed OnboardingWizard:
// the ring is a lightweight, data-derived nudge, not a config flow.
//
// Completion is DERIVED from real tenant data (see `firstRunProgress`),
// never a checkbox the user ticks — so the ring can't lie, and it vanishes
// the moment the underlying work is actually done.

/** The two first-run steps, also used as their completion-signal keys. */
export type FirstRunSignal = 'first-field-mapped' | 'first-job-logged';

export interface FirstRunStep {
    /** Stable id — doubles as the completion-signal key. */
    id: FirstRunSignal;
    /**
     * i18n KEY for the imperative step label, under `dashboard.firstRun`.
     *
     * A key and not prose. These six strings were hard-coded ENGLISH and
     * `FirstRunCard` rendered them raw, on the first screen a new farm sees,
     * in a product where about four in five users are on Bulgarian (#2858).
     * `OnboardingWizard` next door already does it this way — `labelKey` plus
     * `t(step.labelKey)` — so this is the house shape rather than a new one.
     */
    labelKey: string;
    /** i18n key for the one-line reason it matters. */
    hintKey: string;
    /** Tenant-relative path the CTA opens (joined with the tenant base). */
    href: string;
    /** i18n key for the CTA button label. */
    ctaKey: string;
}

export const FIRST_RUN_STEPS: ReadonlyArray<FirstRunStep> = [
    {
        id: 'first-field-mapped',
        // The nouns moved with the strings. This step maps a LOCATION — a
        // «Блок» in `docs/nav-vocabulary.md` — and the old copy called it a
        // "field" in the label, a "parcel" in the hint and a "location" in the
        // same sentence: three nouns for a two-concept flow. The hint still
        // names the parcel, because a parcel is literally what the operator
        // draws inside the block.
        labelKey: 'stepMapBlockLabel',
        hintKey: 'stepMapBlockHint',
        href: '/locations',
        ctaKey: 'stepMapBlockCta',
    },
    {
        id: 'first-job-logged',
        labelKey: 'stepLogJobLabel',
        // "the FIELD record" was ambiguous in English and untranslatable as
        // written — it meant the farm diary, not a field. The Bulgarian says
        // «записът в дневника» and the English now says "diary record".
        hintKey: 'stepLogJobHint',
        href: '/farm-tasks',
        ctaKey: 'stepLogJobCta',
    },
];

/**
 * Per-tenant localStorage key for dismissing the first-run card. Tenant-
 * scoped (not per-user) because "this farm is set up" is a tenant-level
 * fact — once any operator dismisses it, the farm is past onboarding.
 */
export function firstRunDismissKey(tenantId: string): string {
    return `inflect:onboarding-firstrun:dismissed:${tenantId}`;
}

/** Real-data signals the card reads from the existing `/dashboard/ag` payload. */
export interface FirstRunSignals {
    fieldMapped: boolean;
    jobLogged: boolean;
}

export interface FirstRunProgress {
    steps: ReadonlyArray<{ step: FirstRunStep; done: boolean }>;
    completedCount: number;
    total: number;
    allComplete: boolean;
}

/**
 * Derive first-run progress from real tenant signals. Pure — no storage,
 * no React, no fetch — so the card adds zero network cost (it reads the
 * payload the dashboard strip already loaded) and the logic unit-tests in
 * isolation.
 */
export function firstRunProgress(signals: FirstRunSignals): FirstRunProgress {
    const doneById: Record<FirstRunSignal, boolean> = {
        'first-field-mapped': signals.fieldMapped,
        'first-job-logged': signals.jobLogged,
    };
    const steps = FIRST_RUN_STEPS.map((step) => ({ step, done: doneById[step.id] }));
    const completedCount = steps.filter((s) => s.done).length;
    return {
        steps,
        completedCount,
        total: steps.length,
        allComplete: completedCount === steps.length,
    };
}
