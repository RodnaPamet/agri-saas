'use client';

/* TODO(swr-migration): fetch-on-mount + setState pattern (see the
 * admin/security page). Migrate to useTenantSWR with Epic 69. */

import { useState, useEffect, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { cardVariants } from '@/components/ui/card';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';
import { OfficeBuilding } from '@/components/ui/icons/nucleo/office-building';
import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Heading } from '@/components/ui/typography';
import { FormField } from '@/components/ui/form-field';
import { useUnsavedChanges } from '@/components/ui/hooks';
import { Input } from '@/components/ui/input';
import { StatusBadge } from '@/components/ui/status-badge';
import { SkeletonInput } from '@/components/ui/skeleton';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { cn } from '@/lib/cn';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { DCA_PER_HA } from '@/lib/agro/rate-calc';
import { startNumber, startText } from '@/lib/assistant/form-start';
import { useFillOnce, useFormStart } from '@/lib/hooks/use-form-start';

import { FarmEikField, type EikVerification } from './FarmEikField';
import { FarmLogoField } from './FarmLogoField';
import { FarmUrnField } from './FarmUrnField';

// БАБХ ДНЕВНИК — the one-per-tenant farm identity block. Every field is
// optional; the paper form tolerates blanks. eik/urn are encrypted at rest
// (Epic B manifest) — this page only ever sees plaintext. `urn` is saved with
// the form and ALSO sent to staff on its own (`FarmUrnField`).
//
// No ЕГН field: the column was dropped in #2257 (owner ruling 2026-10-24).
// `eik` is not among them: it is submitted once and checked by staff, so
// it has its own field (`FarmEikField`) and is never part of this form's save.
const PROFILE_FIELDS = [
    'producerName',
    'urn',
    'address',
    'municipality',
    'settlement',
    'agricultureDirectorateCity',
    'registrationPlace',
    'registrationEkatte',
    'odbhCity',
] as const;

type ProfileKey = (typeof PROFILE_FIELDS)[number];
type Profile = Record<ProfileKey, string>;

/**
 * Which plain text fields render, in order.
 *
 * Labels come from `admin.farmProfile.fields.*` rather than being written here.
 * They were hard-coded Bulgarian before; on a product whose users are Bulgarian
 * that reads harmless, and it is the exact shape `docs/i18n-airtight-roadmap.md`
 * records as the reason a Bulgarian farmer met English dropdowns — a label
 * living in a config module rather than behind a key.
 */
const TEXT_FIELDS = PROFILE_FIELDS.filter((key) => key !== 'urn');

const EMPTY_PROFILE: Profile = PROFILE_FIELDS.reduce(
    (acc, k) => ({ ...acc, [k]: '' }),
    {} as Profile,
);

/** What the fields hold for an answer from the server. All null when unset. */
const fieldsOf = (data: Record<string, unknown> | null) => ({
    profile: PROFILE_FIELDS.reduce(
        (acc, k) => ({ ...acc, [k]: data?.[k] ?? '' }),
        {} as Profile,
    ),
    sizeHa: data?.sizeHa == null ? '' : String(data.sizeHa),
    grainProduced: ((data?.grainProduced as string[] | null) ?? []).join(', '),
});

export default function AdminFarmProfilePage() {
    const t = useTranslations('admin.farmProfile');
    const apiUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    const [profile, setProfile] = useState<Profile>(EMPTY_PROFILE);
    // Form state is STRINGS because that is what an input holds. The typed
    // values are built at the API boundary, not carried through the form —
    // a half-typed "12." is a valid thing to be looking at and not a number.
    const [sizeHa, setSizeHa] = useState('');
    const [eik, setEik] = useState<{ value: string; verification: EikVerification }>({ value: '', verification: 'NONE' });
    const [urnVerification, setUrnVerification] = useState<EikVerification>('NONE');
    const [farmVerified, setFarmVerified] = useState(false);
    const [grainProduced, setGrainProduced] = useState('');
    // The version this form was filled from. 0 until one is read, so a form whose
    // read failed cannot save its blanks over a stored profile.
    const [version, setVersion] = useState(0);
    // What the fields held when they last matched the server.
    const [saved, setSaved] = useState(() => fieldsOf(null));
    useUnsavedChanges(
        sizeHa !== saved.sizeHa ||
            grainProduced !== saved.grainProduced ||
            PROFILE_FIELDS.some((k) => profile[k] !== saved.profile[k]),
    );
    const [loading, setLoading] = useState(true);
    // Whether the saved details arrived, not only whether the wait is over.
    const [loaded, setLoaded] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);

    /** Where the two numbers stand, from any answer that carries the profile. */
    const showNumbers = useCallback((data: Record<string, unknown> | null) => {
        setEik({ value: (data?.eik as string) ?? '', verification: (data?.eikVerification as EikVerification) ?? 'NONE' });
        setUrnVerification((data?.urnVerification as EikVerification) ?? 'NONE');
        setFarmVerified(data?.farmVerified === true);
    }, []);

    const fillForm = useCallback((data: Record<string, unknown> | null) => {
        const fields = fieldsOf(data);
        setProfile(fields.profile);
        setSizeHa(fields.sizeHa);
        setGrainProduced(fields.grainProduced);
        setSaved(fields);
        setVersion((data?.version as number) ?? 0);
        showNumbers(data);
    }, [showNumbers]);

    const fetchProfile = useCallback(async () => {
        try {
            const res = await fetch(apiUrl('/admin/farm-profile'));
            if (res.ok) {
                fillForm(await res.json());
                setLoaded(true);
            }
        } catch {
            setError(t('loadFailed'));
        } finally {
            setLoading(false);
        }
        // `t` is referentially stable: next-intl's `useTranslations` returns a
        // `useMemo` keyed on cache, formatters, messages, namespace, locale and
        // time zone, all of which the provider memoises. So naming it here
        // satisfies the rule without making this effect re-run per render —
        // which, via `useEffect(…, [fetchProfile])` below, would refetch the
        // profile on every render.
    }, [apiUrl, t, fillForm]);

    // eslint-disable-next-line react-hooks/set-state-in-effect -- the setState lands after an await, in a later task, so this is not the synchronous render cascade the rule is about; the loader is an async useCallback whose deps cannot change while mounted, so it runs once
    useEffect(() => { fetchProfile(); }, [fetchProfile]);

    // What the assistant left for this page (#3891): only what was said, over
    // the saved details. Saving sends the whole form, so nothing is filled in
    // until those details are here; over an empty form the rest would be lost.
    const { start: detailsStart, done: forgetStart } = useFormStart('farm_details', true);
    const [filled, setFilled] = useState(false);
    useFillOnce(
        detailsStart,
        loaded,
        (detailsStart) => {
            const said = detailsStart.values;
            setProfile((saved) =>
                PROFILE_FIELDS.reduce((acc, k) => ({ ...acc, [k]: startText(said, k) ?? saved[k] }), saved),
            );
            const sizeDca = startNumber(said, 'sizeDca');
            if (sizeDca !== undefined) setSizeHa(String(Number((sizeDca / DCA_PER_HA).toFixed(4))));
            const produced = startText(said, 'grainProduced');
            if (produced !== undefined) setGrainProduced(produced);
            setSuccess(null);
            setFilled(true);
        },
        forgetStart,
    );

    /**
     * Staff settled a number while this page was open. Only the numbers are read
     * again: the rest of the form holds what the person has typed.
     */
    const rereadNumbers = async () => {
        const res = await fetch(apiUrl('/admin/farm-profile')).catch(() => null);
        if (!res?.ok) return;
        const data = await res.json();
        showNumbers(data);
        if (data?.urnVerification === 'VERIFIED') {
            setField('urn', data?.urn ?? '');
            setSaved((s) => ({ ...s, profile: { ...s.profile, urn: data?.urn ?? '' } }));
        }
    };

    const handleSave = async () => {
        setSaving(true);
        setError(null);
        setSuccess(null);
        try {
            const res = await fetch(apiUrl('/admin/farm-profile'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'If-Match': String(version) },
                body: JSON.stringify({
                    ...profile,
                    // Blank clears the field; anything unparseable is sent as
                    // null rather than 0, because a farm of zero hectares and
                    // a farm nobody has measured are different claims.
                    // Accept the Bulgarian decimal comma as well as the dot.
                    sizeHa: (() => {
                        const raw = sizeHa.trim().replace(',', '.');
                        if (raw === '') return null;
                        const n = Number(raw);
                        return Number.isFinite(n) ? n : null;
                    })(),
                    grainProduced: grainProduced
                        .split(',')
                        .map((g) => g.trim())
                        .filter((g) => g !== ''),
                }),
            });
            if (!res.ok) {
                // `error` is `{ code, message }`, with the message already in
                // the reader's language.
                const data = (await res.json().catch(() => null)) as {
                    error?: { code?: string; message?: string };
                } | null;
                if (data?.error?.code === 'FARM_PROFILE_URN_NOT_EDITABLE') await rereadNumbers();
                throw new Error(data?.error?.message ?? t('saveFailed'));
            }
            // Re-read from the response rather than keeping what was typed: the
            // server normalises (trims, de-duplicates the grains, refuses a
            // negative size), and showing the typed value would hide that.
            fillForm(await res.json());
            setFilled(false);
            setSuccess(t('saved'));
            setTimeout(() => setSuccess(null), 3000);
        } catch (err) {
            setError(err instanceof Error ? err.message : t('saveFailed'));
        } finally {
            setSaving(false);
        }
    };

    const setField = (key: ProfileKey, value: string) =>
        setProfile((p) => ({ ...p, [key]: value }));

    if (loading) {
        return (
            <div className="space-y-section animate-fadeIn">
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: tenantHref('/dashboard') },
                        { label: t('breadcrumbAdmin'), href: tenantHref('/admin') },
                        { label: t('breadcrumbFarmProfile') },
                    ]}
                    className="mb-1"
                />
                <Heading level={2} className="flex items-center gap-tight">
                    <OfficeBuilding className="w-6 h-6 text-[var(--brand-default)]" />
                    {t('loading')}
                </Heading>
                <div className={cn(cardVariants(), 'space-y-default')}>
                    <SkeletonInput />
                    <SkeletonInput />
                    <SkeletonInput />
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-section animate-fadeIn">
            <div>
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: tenantHref('/dashboard') },
                        { label: t('breadcrumbAdmin'), href: tenantHref('/admin') },
                        { label: t('breadcrumbFarmProfile') },
                    ]}
                    className="mb-1"
                />
                <Heading level={1} className="flex items-center gap-tight">
                    <OfficeBuilding className="w-6 h-6 text-[var(--brand-default)]" />
                    {t('heading')}
                </Heading>
            </div>

            {error && <InlineNotice variant="error">{error}</InlineNotice>}
            {success && <InlineNotice variant="success">{success}</InlineNotice>}

            <FilledByAssistant shown={filled} />

            {/* The phone's gold «Дом» button shows it (#3634). */}
            <FarmLogoField />

            <div className={cn(cardVariants(), 'space-y-default')}>
                <div>
                    <div className="flex flex-wrap items-center gap-tight">
                        <Heading level={2}>{t('identityHeading')}</Heading>
                        {farmVerified && <StatusBadge variant="success">{t('farmVerified')}</StatusBadge>}
                    </div>
                    <p className="text-sm text-content-muted mt-1">{t('about')}</p>
                    {!farmVerified && <p className="text-sm mt-1">{t('howToVerify')}</p>}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-default">
                    <FarmEikField
                        eik={eik.value}
                        verification={eik.verification}
                        onSubmitted={() => setEik({ value: '', verification: 'PENDING' })}
                    />
                    <FarmUrnField
                        urn={profile.urn}
                        verification={urnVerification}
                        onChange={(urn) => setField('urn', urn)}
                        onSubmitted={() => setUrnVerification('PENDING')}
                        onDecided={() => void rereadNumbers()}
                    />
                    {TEXT_FIELDS.map((key) => (
                        <FormField
                            key={key}
                            label={t(`fields.${key}`)}
                            description={t.has(`fieldHints.${key}`) ? t(`fieldHints.${key}`) : undefined}
                        >
                            <Input
                                value={profile[key]}
                                onChange={(e) => setField(key, e.target.value)}
                            />
                        </FormField>
                    ))}

                    {/*
                      * A TEXT input with a decimal keypad — deliberately NOT a
                      * native numeric input.
                      *
                      * Two reasons, and the second is the real one. The repo
                      * caps raw numeric inputs in favour of `NumberStepper`,
                      * whose +/- UX is meaningless for a free-entry decimal —
                      * the same rationale its own exemption list records for
                      * the lease-rent field.
                      *
                      * And a native numeric input REJECTS A COMMA. Bulgarian
                      * writes 412,5 — a farmer typing their own decimal
                      * separator gets a silently empty value, which is a worse
                      * failure than any stepper. Both separators are accepted
                      * and normalised on submit.
                      *
                      * (This note avoids spelling the attribute it is about:
                      * the ratchet regexes raw source, so the explanation would
                      * count as an occurrence. The cast-to-any ratchet and the
                      * CI-skip marker behave the same way — text in source is
                      * not inert, and a comment explaining a rule can break it.
                      * Writing this paragraph tripped BOTH ratchets in turn,
                      * which is the most direct demonstration available.)
                      */}
                    <FormField label={t('fields.sizeHa')} description={t('fieldHints.sizeHa')}>
                        <Input
                            inputMode="decimal"
                            value={sizeHa}
                            onChange={(e) => setSizeHa(e.target.value)}
                        />
                    </FormField>

                    <FormField
                        label={t('fields.grainProduced')}
                        description={t('fieldHints.grainProduced')}
                    >
                        <Input
                            value={grainProduced}
                            onChange={(e) => setGrainProduced(e.target.value)}
                        />
                    </FormField>
                </div>
            </div>

            <div className="flex justify-end">
                <Button
                    variant="primary"
                    onClick={handleSave}
                    disabled={saving}
                    loading={saving}
                    id="farm-profile-save-btn"
                >
                    {saving ? t('saving') : t('save')}
                </Button>
            </div>
        </div>
    );
}
