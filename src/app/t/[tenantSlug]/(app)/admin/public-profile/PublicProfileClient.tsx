'use client';

/**
 * The form behind `admin/public-profile` — P6.6 (#1884).
 *
 * Four endpoints, four sections, in the order a farmer completes them:
 * content, address, consent, publish. That order is not cosmetic — it is the
 * order the publication preconditions enforce, so a form laid out any other
 * way would let someone fill in the last box first and be refused for a
 * reason three sections above.
 *
 * ## Why the address is its own call
 *
 * Every other field can only fail on its own validity. The handle is a
 * reservation in a namespace shared with every tenant, so it is the one field
 * refusable because of somebody else — and the refusal carries alternatives.
 * `PUT /farm-brand/handle` answers `FARM_HANDLE_TAKEN` with
 * `details.suggestions`, derived from this farm's own oblast and name, and
 * those are rendered as buttons because retyping a suggestion is how a
 * farmer ends up with a typo of it.
 *
 * ## Why consent is a separate confirm
 *
 * It records that a person was shown a specific text and agreed. The content
 * form autosaves on Save; a consent recorded by the same action would be
 * claiming somebody read something they never opened. So the text is on
 * screen, the checkbox is explicit, and the version sent is the version
 * rendered.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';

import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { startText } from '@/lib/assistant/form-start';
import { useFillOnce, useFormStart } from '@/lib/hooks/use-form-start';
import { useTenantApiUrl, useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Heading } from '@/components/ui/typography';
import { InlineNotice } from '@/components/ui/inline-notice';
import { useUnsavedChanges } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { ShareKitPanel } from '@/components/share/ShareKitPanel';
import { SHARE_EVENT_NAMES } from '@/app-layer/telemetry/usage-events';
import { recordUsageEvent } from '@/lib/telemetry/usage-client';
import { PublicFarmBody } from '@/components/public-profile/public-farm-body';
import { applyVisibility } from '@/lib/public-profile/visibility';
import {
    BULGARIA_REGION_NAME_OPTIONS,
    isBulgariaRegionName,
} from '@/lib/geo/bulgaria-regions';
import type { readFarmBrandDraft } from '@/app-layer/usecases/public-farm-profile';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cardVariants } from '@/components/ui/card';
import { Explained } from '@/components/ui/explained';
import { shareKit } from '@/lib/public-profile/share-links';
import { CONSENT_TEXT_VERSION } from '@/lib/public-profile/consent';
import { cn } from '@/lib/cn';
import { PublicProfileLogoField } from './PublicProfileLogoField';

/** The four `FarmBrand` columns an eye toggle can set (P6.6, #1815). */
type HideColumn = 'hideTagline' | 'hideAbout' | 'hideOblast' | 'hideCrops';

// The consent text version lives in `@/lib/public-profile/consent` since
// #2782: the farm wizard's publish step shows the SAME text and must record
// the same version, or a farm published from the wizard would be re-asked by
// the editor the first time it was opened.


/**
 * The draft as it arrives over the wire — DERIVED from the usecase that
 * produces it.
 *
 * It was a hand-maintained copy of those fifteen fields, and it drifted the
 * first time anything was added server-side: P6.3 (#1812) put `logoUrl` and
 * `photoUrls` on the reader, and this file knew nothing about them until a
 * line referenced one. A copy that only breaks when somebody happens to USE
 * the new field is a copy that is wrong for however long nobody does.
 *
 * `import type` is erased at compile time, so nothing from the server module
 * graph reaches the client bundle — the hazard `lib/billing/entitlements.ts`
 * documents for a RUNTIME import does not apply. Three sibling client
 * components already type-import their usecase for the same reason.
 *
 * The two date fields are the one thing that cannot be inherited: the usecase
 * returns `Date`, and JSON gives this component a string. Overriding exactly
 * those two is narrower than restating all seventeen.
 */
type Draft = Omit<
    NonNullable<Awaited<ReturnType<typeof readFarmBrandDraft>>>,
    'publishedAt' | 'consentedAt'
> & {
    publishedAt: string | null;
    consentedAt: string | null;
};

/**
 * The eye toggle shown under a field — P6.6 (#1815).
 *
 * A `Switch` rather than an eye ICON, deliberately. An eye is ambiguous about
 * which state it depicts — an open eye can read as "it is visible" or as
 * "click to make it visible" — and the two readings are opposites on a control
 * whose whole job is to say whether strangers can see a paragraph. A labelled
 * switch states the current state in words.
 *
 * Labelled "shown publicly", so ON means visible. Phrasing it as "hidden"
 * would make the safe state the ON state, and a switch whose ON position
 * withholds something reads backwards next to the publish switch above it.
 */
function VisibilityToggle({
    label,
    checked,
    onChange,
    disabled,
}: {
    label: string;
    checked: boolean;
    onChange: (next: boolean) => void;
    disabled: boolean;
}) {
    return (
        <label className="mt-tight flex items-center justify-between gap-default">
            <span className="text-content-muted">{label}</span>
            <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} />
        </label>
    );
}

/** What the text fields hold for a draft: to fill them, and to see what changed. */
const fieldsOf = (d: Draft | null) => ({
    displayName: d?.displayName ?? '',
    tagline: d?.tagline ?? '',
    about: d?.about ?? '',
    oblast: d?.oblast ?? '',
    crops: (d?.crops ?? []).join(', '),
    handle: d?.handle ?? '',
});

export function PublicProfileClient({ baseUrl }: { baseUrl: string }) {
    const t = useTranslations('admin.publicProfile');
    // The PUBLIC page's own copy, for the live preview. A second namespace
    // rather than duplicated keys under `admin.publicProfile`: the preview
    // must show the words a visitor sees, and two copies of «Култури» would
    // let the preview and the page disagree about the label as easily as
    // about the markup.
    //
    // Available here because `publicSurfaceMessages` trims the catalogue only
    // for /f/ requests — the admin editor is served the full set.
    const tp = useTranslations('publicFarm');
    const tShare = useTranslations('shareKit');
    const { tenantSlug } = useTenantContext();
    const apiUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    // The shared formatter, not an ad-hoc Intl call:
    // `date-display-consistency` forbids those in app code, and the
    // formatter is keyed on the locale the reader actually chose rather
    // than a hardcoded tag — my first version hardcoded `bg-BG`, so an
    // English reader would have seen a Bulgarian date.
    const { formatDate } = useDateFormat();

    const [draft, setDraft] = useState<Draft | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);

    // Form state is STRINGS because that is what an input holds — the same
    // reason `admin/farm-profile` keeps its numeric fields as text.
    const [displayName, setDisplayName] = useState('');
    const [tagline, setTagline] = useState('');
    const [about, setAbout] = useState('');
    const [oblast, setOblast] = useState('');

    /**
     * The 28 oblasti by BULGARIAN NAME, never by ISO code — #2068.
     *
     * `BULGARIA_REGION_OPTIONS` is valued by code (`BG-08`) and belongs to the
     * exchange. `FarmBrand.oblast` holds a name: the iOS client writes one, and
     * `searchPublicFarms` compares it with `lower()` (#1909). Wiring this to the
     * code list would store a value the browse filter can never match — worse
     * than the free text this replaced, because free text at least sometimes
     * matched.
     *
     * A stored value that is NOT one of the 28 is KEPT as its own option rather
     * than dropped. Dropping it would make the combobox render empty over a
     * farm that does have an oblast, and the next save would then write null —
     * destroying data by opening a form. Free text was the only way to enter
     * one before this change, so such values exist by construction, and the
     * label marks it so the farmer can see why it looks different.
     */
    const oblastOptions = useMemo<ComboboxOption[]>(() => {
        const base = [...BULGARIA_REGION_NAME_OPTIONS];
        if (oblast !== '' && !isBulgariaRegionName(oblast)) {
            return [{ value: oblast, label: t('oblastUnlisted', { value: oblast }) }, ...base];
        }
        return base;
    }, [oblast, t]);
    const [crops, setCrops] = useState('');

    const [handleInput, setHandleInput] = useState('');
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [consentChecked, setConsentChecked] = useState(false);
    /**
     * True while the owner has asked for the page to go public and has not yet
     * agreed to the consent text. The switch reads as ON during this window —
     * it reflects what they asked for, with the confirmation shown underneath —
     * and snaps back if they cancel.
     */
    const [consentPending, setConsentPending] = useState(false);
    // The logo as the editor holds it — owned here rather than by the logo
    // field so the live preview follows an upload at once.
    const [logo, setLogo] = useState<string | null>(null);
    // A removal inside its undo window: hidden in the field AND the preview.
    const [logoPending, setLogoPending] = useState<string | null>(null);

    const hydrate = useCallback((d: Draft | null) => {
        setDraft(d);
        setLogo(d?.logoMediaHash ?? null);
        const fields = fieldsOf(d);
        setDisplayName(fields.displayName);
        setTagline(fields.tagline);
        setAbout(fields.about);
        setOblast(fields.oblast);
        setCrops(fields.crops);
        setHandleInput(fields.handle);
    }, []);

    // The switches and the logo save themselves; only the text waits for a button.
    const saved = fieldsOf(draft);
    useUnsavedChanges(
        displayName !== saved.displayName ||
            tagline !== saved.tagline ||
            about !== saved.about ||
            oblast !== saved.oblast ||
            crops !== saved.crops ||
            handleInput !== saved.handle,
    );

    const load = useCallback(async () => {
        try {
            const res = await fetch(apiUrl('/farm-brand'));
            if (!res.ok) throw new Error();
            hydrate((await res.json()) as Draft | null);
            setLoaded(true);
        } catch {
            setError(t('loadFailed'));
        } finally {
            setLoading(false);
        }
        // `t` is referentially stable — next-intl memoises it — so naming it
        // satisfies the exhaustive-deps rule without re-running this effect
        // on every render, which would refetch the draft each time.
    }, [apiUrl, hydrate, t]);

    /**
     * Re-read the draft WITHOUT touching the form — for the logo field (#3802).
     *
     * `load` re-hydrates every text field from the server, which is right
     * after the form's own save and wrong after a logo save: an owner who
     * typed a tagline and then uploaded a logo lost the tagline. What a logo
     * save changes on the draft is the consent / publication / withheld
     * state, and that is all this replaces. The logo itself is the field's to
     * hold, so it is not reset from the server either.
     */
    const refreshDraft = useCallback(async () => {
        try {
            const res = await fetch(apiUrl('/farm-brand'));
            if (!res.ok) return;
            setDraft((await res.json()) as Draft | null);
        } catch {
            // A failed refresh leaves the last draft on screen; the save
            // itself succeeded, and the next full load corrects any drift.
        }
    }, [apiUrl]);

    // eslint-disable-next-line react-hooks/set-state-in-effect -- the setState lands after an await, in a later task, so this is not the synchronous render cascade the rule is about; the loader is an async useCallback whose deps cannot change while mounted, so it runs once (`hydrate` is useCallback with EMPTY deps and `t` is memoised by next-intl, so #1952 does not apply here — checked rather than assumed)
    useEffect(() => { void load(); }, [load]);

    // What the assistant was told, over the saved words (#3891). Saving sends
    // every field, so nothing is filled in until the saved ones are here.
    const { start, done: forgetStart } = useFormStart('public_page', true);
    const [filled, setFilled] = useState(false);
    const [loaded, setLoaded] = useState(false);
    useFillOnce(
        start,
        loaded,
        (start) => {
            const said = (field: string) => startText(start.values, field);
            setDisplayName((saved) => said('displayName') ?? saved);
            setTagline((saved) => said('tagline') ?? saved);
            setAbout((saved) => said('about') ?? saved);
            setOblast((saved) => said('oblast') ?? saved);
            setCrops((saved) => said('crops') ?? saved);
            setSuccess(null);
            setFilled(true);
        },
        forgetStart,
    );

    /**
     * One request helper, because all four endpoints fail the same way and a
     * coded refusal has to reach the right place: `FARM_HANDLE_TAKEN` needs
     * its suggestions rendered, everything else is a sentence.
     */
    const send = useCallback(
        async (path: string, body: unknown): Promise<Record<string, unknown> | null> => {
            setBusy(true);
            setError(null);
            setSuccess(null);
            try {
                const res = await fetch(apiUrl(path), {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                });
                const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
                if (!res.ok) {
                    // The envelope is NESTED — `{ error: { code, message,
                    // requestId, details, params } }`, per `ErrorResponse` in
                    // the spec. A flat read of `data.code` compiles, returns
                    // undefined, and silently turns every coded refusal into
                    // the generic message: `FARM_HANDLE_TAKEN` would have lost
                    // its suggestions entirely. The rendered test caught it.
                    const err = (data.error ?? {}) as {
                        code?: string;
                        message?: string;
                        details?: { suggestions?: string[] };
                    };
                    if (err.code === 'FARM_HANDLE_TAKEN') {
                        setSuggestions(err.details?.suggestions ?? []);
                        setError(t('addressTaken'));
                        return null;
                    }
                    // A coded refusal carries a message the API wrote for a
                    // person; showing it beats a generic failure, and the
                    // codes this form can provoke are all actionable.
                    setError(err.message ?? t('saveFailed'));
                    return null;
                }
                return data;
            } catch {
                setError(t('saveFailed'));
                return null;
            } finally {
                setBusy(false);
            }
        },
        [apiUrl, t],
    );

    const saveContent = async () => {
        const ok = await send('/farm-brand', {
            displayName: displayName.trim() === '' ? null : displayName.trim(),
            tagline: tagline.trim() === '' ? null : tagline.trim(),
            about: about.trim() === '' ? null : about.trim(),
            oblast: oblast.trim() === '' ? null : oblast.trim(),
            crops: crops
                .split(',')
                .map((c) => c.trim())
                .filter((c) => c !== ''),
        });
        if (ok) {
            setSuccess(t('saved'));
            setFilled(false);
            await load();
        }
    };

    const claimHandle = async (candidate?: string) => {
        setSuggestions([]);
        const value = (candidate ?? handleInput).trim();
        if (value === '') return;
        const ok = await send('/farm-brand/handle', { handle: value });
        if (ok) {
            // The STORED handle, not what was typed: the API normalises, and
            // echoing the input would leave an owner expecting an address
            // that does not exist.
            setHandleInput(String(ok.handle ?? value));
            setSuccess(t('addressNormalised', { url: `/f/${String(ok.handle ?? value)}` }));
            await load();
        }
    };

    const setPublished = async (next: boolean) => {
        const ok = await send('/farm-brand/publication', { published: next });
        // #2782's funnel: a publish from the editor counts like one from the
        // prompt, or the funnel would undercount the farms the prompt sent here.
        if (ok && next) recordUsageEvent(tenantSlug, 'profile_published');
        if (ok) {
            setSuccess(t('saved'));
            await load();
        }
    };

    /**
     * Whether the recorded consent still covers the text THIS build renders.
     *
     * A timestamp alone is not enough. `consentTextVersion` exists so that
     * "they agreed" can be held against a specific wording, and a farm that
     * agreed to v1 has not agreed to v2 — so a changed text re-asks rather
     * than inheriting an older answer. That is the whole reason the version is
     * stored alongside the timestamp.
     */
    const consentIsCurrent =
        !!draft?.consentedAt && draft.consentTextVersion === CONSENT_TEXT_VERSION;

    /**
     * The visibility switch.
     *
     * OFF is immediate and never gated. A farm must always be able to take its
     * page down — the usecase makes the same choice, applying the publication
     * preconditions only to `published: true` — and asking somebody to agree
     * to something in order to STOP publishing would be absurd.
     *
     * ON asks first. The consent is raised BY this action rather than standing
     * as a separate step to have completed earlier, so the agreement is made
     * at the moment it has an effect.
     */
    const setVisible = async (next: boolean) => {
        if (!next) {
            setConsentPending(false);
            setConsentChecked(false);
            await setPublished(false);
            return;
        }
        if (consentIsCurrent) {
            await setPublished(true);
            return;
        }
        setConsentChecked(false);
        setConsentPending(true);
    };

    const cancelConsent = () => {
        setConsentPending(false);
        setConsentChecked(false);
    };

    /**
     * Record the consent, then publish — in that order, as two calls.
     *
     * Not one call, and not a field on the content save. Consent is a legal
     * artefact rather than editor state: the content form autosaves, and an
     * autosave that recorded consent would be claiming somebody read something
     * they never saw.
     *
     * The order matters on the failure path too. If the consent is recorded and
     * publication is then refused — no public name, say — the consent STANDS
     * and the page stays private. That is the safe direction: a recorded
     * agreement with nothing published is a true statement about what the owner
     * agreed to, where a published page with no record would not be.
     */
    const confirmConsentAndPublish = async () => {
        const consented = await send('/farm-brand/consent', {
            textVersion: CONSENT_TEXT_VERSION,
        });
        if (!consented) return;

        const published = await send('/farm-brand/publication', { published: true });
        setConsentChecked(false);
        if (published) {
            recordUsageEvent(tenantSlug, 'profile_published');
            setConsentPending(false);
            setSuccess(t('saved'));
        }
        // Re-read either way: the consent is recorded even when the publication
        // that followed it was refused, and the form must show that. The draft
        // only — confirming consent must not reset text the owner has typed
        // and not yet saved (#3802).
        await refreshDraft();
    };

    /**
     * The eye toggle for one field — P6.6 (#1815).
     *
     * Saves immediately rather than waiting for Save, like `setIndexable`
     * below and unlike the text fields: a switch that needed a separate Save
     * to take effect would leave the owner unsure whether a field is public
     * right now, which is the one question this control exists to answer.
     *
     * Sends ONLY the flag being changed. The route treats an omitted field as
     * untouched, so hiding the tagline cannot disturb the «За стопанството»
     * text or another flag.
     */
    const setHidden = async (column: HideColumn, hidden: boolean) => {
        const ok = await send('/farm-brand', { [column]: hidden });
        if (ok) {
            setSuccess(t('saved'));
            await refreshDraft();
        }
    };

    const setIndexable = async (next: boolean) => {
        const ok = await send('/farm-brand', { indexable: next });
        if (ok) {
            setSuccess(t('saved'));
            await refreshDraft();
        }
    };

    if (loading) {
        return (
            <div className="flex flex-col gap-tight">
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: tenantHref('/dashboard') },
                        { label: t('breadcrumbAdmin'), href: tenantHref('/admin') },
                        { label: t('breadcrumbPublicProfile') },
                    ]}
                    className="mb-1"
                />
                <p className="text-content-muted">{t('loading')}</p>
            </div>
        );
    }

    // A moderator's takedown overrides the owner's switch (owner ruling
    // 2026-12-21): nothing is public, so nothing is offered for sharing.
    const removedByModeration = draft?.removedByModeration ?? false;
    const kit =
        draft?.published && draft.handle && !removedByModeration
            ? shareKit(draft.handle, draft.displayName ?? draft.handle, baseUrl)
            : null;

    return (
        <div className="flex flex-col gap-loose">
            <div className="flex flex-col gap-tight">
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: tenantHref('/dashboard') },
                        { label: t('breadcrumbAdmin'), href: tenantHref('/admin') },
                        { label: t('breadcrumbPublicProfile') },
                    ]}
                    className="mb-1"
                />
                <Explained title={<Heading level={1}>{t('heading')}</Heading>} name={t('heading')}>
                    {t('intro')}
                </Explained>
            </div>

            {error && (
                <InlineNotice variant="error" onDismiss={() => setError(null)}>
                    {error}
                </InlineNotice>
            )}
            {success && (
                <InlineNotice variant="success" onDismiss={() => setSuccess(null)}>
                    {success}
                </InlineNotice>
            )}

            {/* ── content ── */}
            <section className={cn(cardVariants(), 'flex flex-col gap-default')}>
                <FilledByAssistant shown={filled} />
                <FormField label={t('displayNameLabel')} explains={t('displayNameHelp')}>
                    <Input
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        maxLength={120}
                    />
                </FormField>
                <FormField label={t('taglineLabel')} explains={t('taglineHelp')}>
                    <Input
                        value={tagline}
                        onChange={(e) => setTagline(e.target.value)}
                        maxLength={200}
                    />
                </FormField>
                <VisibilityToggle
                    label={t('shownPublicly')}
                    checked={!draft?.hideTagline}
                    onChange={(shown) => setHidden('hideTagline', !shown)}
                    disabled={busy}
                />
                <FormField label={t('aboutLabel')} description={t('aboutHelp')}>
                    <Textarea
                        value={about}
                        onChange={(e) => setAbout(e.target.value)}
                        maxLength={2000}
                        rows={6}
                    />
                </FormField>
                <VisibilityToggle
                    label={t('shownPublicly')}
                    checked={!draft?.hideAbout}
                    onChange={(shown) => setHidden('hideAbout', !shown)}
                    disabled={busy}
                />
                <FormField label={t('oblastLabel')} description={t('oblastHelp')}>
                    <Combobox
                        id="public-profile-oblast"
                        options={oblastOptions}
                        selected={oblastOptions.find((o) => o.value === oblast) ?? null}
                        setSelected={(o) => setOblast(o?.value ?? '')}
                        placeholder={t('oblastPlaceholder')}
                        searchPlaceholder={t('oblastSearchPlaceholder')}
                        matchTriggerWidth
                    />
                </FormField>
                <VisibilityToggle
                    label={t('shownPublicly')}
                    checked={!draft?.hideOblast}
                    onChange={(shown) => setHidden('hideOblast', !shown)}
                    disabled={busy}
                />
                <FormField label={t('cropsLabel')} description={t('cropsHelp')}>
                    <Input value={crops} onChange={(e) => setCrops(e.target.value)} />
                </FormField>
                <VisibilityToggle
                    label={t('shownPublicly')}
                    checked={!draft?.hideCrops}
                    onChange={(shown) => setHidden('hideCrops', !shown)}
                    disabled={busy}
                />
                <div>
                    <Button onClick={saveContent} disabled={busy}>
                        {busy ? t('saving') : t('save')}
                    </Button>
                </div>
            </section>

            {/* ── logo (no photos: owner ruling 2026-12-22) ── */}
            <PublicProfileLogoField
                logo={logo}
                setLogo={setLogo}
                pending={logoPending}
                setPending={setLogoPending}
                apiUrl={apiUrl}
                disabled={busy}
                onSaved={refreshDraft}
            />

            {/* ── address ── */}
            <section className={cn(cardVariants(), 'flex flex-col gap-default')}>
                <Heading level={2}>{t('addressHeading')}</Heading>
                <FormField label={t('addressLabel')} description={t('addressHelp')}>
                    <Input
                        value={handleInput}
                        onChange={(e) => setHandleInput(e.target.value)}
                        maxLength={200}
                    />
                </FormField>
                {suggestions.length > 0 && (
                    <div className="flex flex-col gap-tight">
                        <p className="text-content-muted">{t('addressSuggestions')}</p>
                        <div className="flex flex-wrap gap-tight">
                            {suggestions.map((s) => (
                                // Buttons, not text: retyping a suggestion is
                                // how an owner ends up with a typo of it.
                                <Button
                                    key={s}
                                    variant="secondary"
                                    disabled={busy}
                                    onClick={() => claimHandle(s)}
                                >
                                    {s}
                                </Button>
                            ))}
                        </div>
                    </div>
                )}
                <div>
                    <Button onClick={() => claimHandle()} disabled={busy}>
                        {t('addressClaim')}
                    </Button>
                </div>
            </section>

            {/* ── live preview ── */}
            <section className={cn(cardVariants(), 'flex flex-col gap-default')}>
                <Explained
                    title={<Heading level={2}>{t('previewHeading')}</Heading>}
                    name={t('previewHeading')}
                >
                    {t('previewHelp')}
                </Explained>
                {/* The SAME component `/f/[handle]` renders, so the preview
                    cannot drift from the page. Fed with the LIVE form values
                    rather than the saved draft, so an unsaved edit is visible
                    — which is the whole point of a preview rather than a link.

                    `applyVisibility` is the same function the projection uses,
                    so a field hidden by its eye toggle disappears here exactly
                    as it will for a visitor. A preview that showed hidden text
                    would be believed. */}
                <div className="rounded-lg border border-border-subtle p-default">
                    {(() => {
                        const visible = applyVisibility(
                            {
                                tagline: tagline.trim() || null,
                                about: about.trim() || null,
                                oblast: oblast.trim() || null,
                                crops: crops
                                    .split(',')
                                    .map((c) => c.trim())
                                    .filter((c) => c !== ''),
                            },
                            {
                                hideTagline: draft?.hideTagline ?? false,
                                hideAbout: draft?.hideAbout ?? false,
                                hideOblast: draft?.hideOblast ?? false,
                                hideCrops: draft?.hideCrops ?? false,
                            },
                        );
                        return (
                            <PublicFarmBody
                                profile={{
                                    // The page's `displayName` column is NOT
                                    // NULL, so an empty form field previews as
                                    // the placeholder rather than as a blank
                                    // heading — a publication precondition
                                    // refuses it long before it could ship.
                                    displayName: displayName.trim() || t('previewNoName'),
                                    ...visible,
                                    // P6.3 (#1812). From the SAVED draft, not
                                    // from form state, and not through
                                    // `applyVisibility`: images are
                                    // NOT_HIDEABLE, so there is no toggle to
                                    // apply and passing them through one would
                                    // invent a flag the allowlist says does
                                    // not exist.
                                    //
                                    // The logo is fed from the logo field's
                                    // LOCAL state, through the owner's own
                                    // route: the public route answers only
                                    // for a published hash, so a just-
                                    // uploaded logo would be missing from the
                                    // pane that claims to show the page.
                                    //
                                    // Withheld exactly as the projection
                                    // withholds it while a live page's
                                    // consent predates the text naming the
                                    // logo: a preview showing it would be
                                    // believed. No photographs: the page
                                    // shows none (owner ruling 2026-12-22).
                                    logoUrl:
                                        logo && logo !== logoPending && !draft?.logoWithheld
                                            ? apiUrl(`/farm-brand/media/${logo}`)
                                            : null,
                                    photoUrls: [],
                                }}
                                labels={{
                                    oblastLine: visible.oblast
                                        ? tp('oblast', { oblast: visible.oblast })
                                        : null,
                                    cropsTitle: tp('cropsTitle'),
                                    aboutTitle: tp('aboutTitle'),
                                    // The PREVIEWED name, not the saved one,
                                    // so alt text and heading agree while the
                                    // owner is still typing.
                                    logoAlt: tp('logoAlt', {
                                        farm: displayName.trim() || t('previewNoName'),
                                    }),
                                    photoAlt: (n: number) =>
                                        tp('photoAlt', {
                                            n,
                                            farm: displayName.trim() || t('previewNoName'),
                                        }),
                                    morePhotos: (n: number) => tp('morePhotos', { n }),
                                }}
                            />
                        );
                    })()}
                </div>
            </section>

            {/* ── visibility, and the consent it raises ── */}
            <section className={cn(cardVariants(), 'flex flex-col gap-default')}>
                <Heading level={2}>{t('visibilityHeading')}</Heading>
                {removedByModeration && (
                    <InlineNotice variant="warning">{t('removedByModeration')}</InlineNotice>
                )}
                {/* The page is live without its logo because the recorded
                    consent predates the text naming it (v3). The way back
                    is the same consent panel turning visibility on raises —
                    confirming it records the current text and republishes. */}
                {draft?.logoWithheld && !consentPending && (
                    <InlineNotice variant="warning">
                        <span className="flex flex-col gap-tight">
                            <span>{t('logoWithheld')}</span>
                            <span>
                                <Button
                                    type="button"
                                    variant="secondary"
                                    disabled={busy}
                                    onClick={() => {
                                        setConsentChecked(false);
                                        setConsentPending(true);
                                    }}
                                >
                                    {t('logoWithheldAction')}
                                </Button>
                            </span>
                        </span>
                    </InlineNotice>
                )}
                <p className="text-content-muted">
                    {draft?.published && draft.publishedAt && !removedByModeration
                        ? t('publishedAt', {
                              date: formatDate(draft.publishedAt),
                          })
                        : t('notPublished')}
                </p>

                <label className="flex items-center justify-between gap-default">
                    <span className="flex flex-col">
                        <span>{t('visibilityLabel')}</span>
                        <span className="text-content-muted">{t('visibilityHelp')}</span>
                    </span>
                    {/* Reads ON while a consent is pending: the switch shows
                        what was ASKED FOR, and the confirmation below says what
                        is still needed. Cancelling returns it to off, and the
                        page is private throughout. */}
                    <Switch
                        checked={(draft?.published ?? false) || consentPending}
                        onCheckedChange={setVisible}
                        // Under a moderator's hold only the way OFF stays
                        // open, as the API allows: a farm may always withdraw
                        // its own page, and withdrawing means a later restore
                        // will not bring it back. Turning it ON is refused.
                        disabled={busy || (removedByModeration && !draft?.published)}
                    />
                </label>

                {/* The consent, raised BY turning visibility on rather than
                    standing as an earlier step — so the agreement is made at
                    the moment it has an effect. */}
                {consentPending && (
                    <div className="flex flex-col gap-default border-t border-border-subtle pt-default">
                        <Heading level={3}>{t('consentHeading')}</Heading>
                        {/* A LIVE page reaches this panel only from the
                            «logo withheld» notice: it is already public and
                            stays so, and the new text is what brings the logo
                            onto it. «before the page becomes public» would be
                            false there. */}
                        {draft?.consentedAt && (
                            <InlineNotice variant="warning">
                                {t(draft.published ? 'consentStaleLive' : 'consentStale')}
                            </InlineNotice>
                        )}
                        <p className="text-content-muted">
                            {t(draft?.published ? 'consentIntroLive' : 'consentIntro')}
                        </p>
                        {/* `whitespace-pre-line`, because the text has
                            paragraphs and a consent record should describe what
                            was actually on screen — collapsing it would change
                            what was agreed to. */}
                        <p className="whitespace-pre-line">{t('consentBody')}</p>
                        <label className="flex items-center gap-tight">
                            <Checkbox
                                checked={consentChecked}
                                onCheckedChange={(v) => setConsentChecked(v === true)}
                            />
                            <span>{t('consentAgree')}</span>
                        </label>
                        <div className="flex gap-tight">
                            <Button
                                onClick={confirmConsentAndPublish}
                                disabled={busy || !consentChecked}
                            >
                                {t('consentConfirm')}
                            </Button>
                            <Button onClick={cancelConsent} disabled={busy} variant="secondary">
                                {t('consentCancel')}
                            </Button>
                        </div>
                    </div>
                )}

                {consentIsCurrent && !consentPending && (
                    <InlineNotice variant="info">
                        {t('consentRecorded', {
                            date: formatDate(draft!.consentedAt!),
                        })}
                    </InlineNotice>
                )}

                <label className="flex items-center justify-between gap-default">
                    <span className="flex flex-col">
                        <span>{t('indexableLabel')}</span>
                        <span className="text-content-muted">{t('indexableHelp')}</span>
                    </span>
                    <Switch
                        checked={draft?.indexable ?? false}
                        onCheckedChange={setIndexable}
                        disabled={busy}
                    />
                </label>

                {kit && (
                    /* The share kit — #2772. It REPLACED a bare url, a QR and
                       the card link, which were the whole kit until then:
                       the Viber forward `shareKit()` composed had no control
                       that used it.

                       The A6 card is the panel's `printHref`. NO disabled
                       state, and that is deliberate: the route refuses an
                       unpublished farm with `FARM_BRAND_NOT_PUBLISHED`, and
                       this whole block is gated on `kit`, which is non-null
                       only when `published && handle` — the same conditions.
                       So the affordance's PRESENCE is the condition. */
                    <ShareKitPanel
                        kit={kit}
                        idPrefix="profile-share"
                        shareTitle={draft?.displayName ?? undefined}
                        printHref={apiUrl('/farm-brand/share-card')}
                        labels={{
                            heading: tShare('heading'),
                            nativeShare: tShare('native'),
                            viber: tShare('viber'),
                            whatsapp: tShare('whatsapp'),
                            copyLink: tShare('copyLink'),
                            copyText: tShare('copyText'),
                            copied: tShare('copied'),
                            qrTitle: tShare('qrTitle'),
                            printCard: t('downloadCard'),
                            printCardHint: t('downloadCardHint'),
                        }}
                        onShared={(channel) =>
                            recordUsageEvent(tenantSlug, SHARE_EVENT_NAMES.profile[channel])
                        }
                    />
                )}
            </section>
        </div>
    );
}
