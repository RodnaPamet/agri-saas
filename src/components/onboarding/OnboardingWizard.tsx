'use client';

/* TODO(swr-migration): this file has fetch-on-mount + setState
 * patterns flagged by react-hooks/set-state-in-effect. Each call site
 * carries an inline disable directive; collectively they should
 * migrate to useTenantSWR (Epic 69 shape) so the rule can lift. */

import { useState, useEffect, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';
import { Combobox } from '@/components/ui/combobox';
import { Button } from '@/components/ui/button';
import { useEnterSubmit, useUnsavedChanges } from '@/components/ui/hooks';
import {
    Building2,
    ShieldCheck,
    AlertTriangle,
    Users,
    CheckCircle2,
    ChevronRight,
    ChevronLeft,
    Loader2,
    Save,
    Sparkles,
} from 'lucide-react';
import { StatusBadge } from '@/components/ui/status-badge';
import { Heading } from '@/components/ui/typography';
import { Card, cardVariants } from '@/components/ui/card';
import { InlineNotice } from '@/components/ui/inline-notice';
import { cn } from '@/lib/cn';
import { ONBOARDING_STEPS, type OnboardingStep } from '@/lib/schemas/onboarding';

// ─── Step Definitions ───
//
// Elevation PR-6 — per-step gradient strings retired. Step icons
// render in the canonical state colours (muted at rest, brand when
// active, success when completed).
//
// The farm onboarding is intentionally minimal: the company profile and the
// team. The compliance-era steps — frameworks, assets, practices, risks,
// review — went with the GRC teardown, and their step-content components went
// with #3332, which is also where this list stopped being its own.
//
// DERIVED from `ONBOARDING_STEPS`, which is the server's list too. It used to
// be a third vocabulary: two names here, six in the schema the route
// validates, seven in the usecase that PERSISTS `currentStep`. The resume
// below reads that column and silently ignores a value it cannot find, so a
// farm that completed the company profile reopened on the company profile —
// measured on production, one farm, for weeks. Deriving the list is what
// makes a disagreement impossible rather than unnoticed.
const STEP_CHROME: Record<OnboardingStep, { labelKey: string; icon: typeof Building2 }> = {
    COMPANY_PROFILE: { labelKey: 'stepCompanyProfile', icon: Building2 },
    TEAM_SETUP: { labelKey: 'stepTeam', icon: Users },
};

const STEPS = ONBOARDING_STEPS.map((key) => ({ key, ...STEP_CHROME[key] }));

type StepKey = OnboardingStep;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type StepData = Record<string, any>;

interface OnboardingState {
    status: string;
    currentStep: string;
    completedSteps: string[];
    stepData: StepData;
    startedAt: string | null;
    completedAt: string | null;
}

// ─── API helpers ───

function apiUrl(tenantSlug: string, path: string) {
    return `/api/t/${tenantSlug}/onboarding/${path}`;
}

async function apiFetch<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
    const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Request failed' }));
        const msg = typeof err.error === 'string' ? err.error
            : typeof err.message === 'string' ? err.message
            : JSON.stringify(err.error ?? err);
        throw new Error(msg || `HTTP ${res.status}`);
    }
    return res.json();
}

// ─── Main Wizard Component ───

export default function OnboardingWizard() {
    const t = useTranslations('onboarding');
    const { tenantSlug, permissions } = useTenantContext();
    const tenantHref = useTenantHref();
    const router = useRouter();

    const [state, setState] = useState<OnboardingState | null>(null);
    const [activeStepIdx, setActiveStepIdx] = useState(0);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [localData, setLocalData] = useState<StepData>({});
    const [unsaved, setUnsaved] = useState<readonly StepKey[]>([]);
    useUnsavedChanges(unsaved.length > 0);
    const markSaved = (step: StepKey) => setUnsaved(prev => prev.filter(s => s !== step));
    const [successBanner, setSuccessBanner] = useState(false);

    // ─── Load state ───
    const loadState = useCallback(async () => {
        if (!permissions.canAdmin) return;
        try {
            setLoading(true);
            const s = await apiFetch<OnboardingState>(apiUrl(tenantSlug, 'state'));
            setState(s);
            setLocalData((s.stepData as StepData) || {});

            // Set active step to current
            const idx = STEPS.findIndex(st => st.key === s.currentStep);
            if (idx >= 0) setActiveStepIdx(idx);
        } catch (e) {
            setError(e instanceof Error ? e.message : t('errLoadState'));
        } finally {
            setLoading(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` is a stable next-intl binding
    }, [tenantSlug, permissions.canAdmin]);

    // eslint-disable-next-line react-hooks/set-state-in-effect -- the setState lands after an await, in a later task, so this is not the synchronous render cascade the rule is about; the loader is an async useCallback whose deps cannot change while mounted, so it runs once
    useEffect(() => { loadState(); }, [loadState]);

    // ─── Start onboarding ───
    const handleStart = async () => {
        try {
            setSaving(true);
            const s = await apiFetch<OnboardingState>(apiUrl(tenantSlug, 'start'), 'POST');
            setState(s);
        } catch (e) {
            setError(e instanceof Error ? e.message : t('errStart'));
        } finally {
            setSaving(false);
        }
    };

    // ─── Save step data ───
    const handleSaveStep = async (step: StepKey, data: StepData) => {
        try {
            setSaving(true);
            setError(null);
            await apiFetch(apiUrl(tenantSlug, 'step'), 'POST', { step, action: 'save', data });
            setLocalData(prev => ({ ...prev, [step]: data }));
            markSaved(step);
        } catch (e) {
            setError(e instanceof Error ? e.message : t('errSave'));
        } finally {
            setSaving(false);
        }
    };

    // ─── Complete step ───
    const handleCompleteStep = async (step: StepKey) => {
        try {
            setSaving(true);
            setError(null);
            // Save any local data first
            const stepLocalData = localData[step] || {};
            if (Object.keys(stepLocalData).length > 0) {
                await apiFetch(apiUrl(tenantSlug, 'step'), 'POST', { step, action: 'save', data: stepLocalData });
                markSaved(step);
            }
            // Then complete
            const s = await apiFetch<OnboardingState>(apiUrl(tenantSlug, 'step'), 'POST', { step, action: 'complete' });
            setState(s);
            // Advance to next step
            const nextIdx = activeStepIdx + 1;
            if (nextIdx < STEPS.length) setActiveStepIdx(nextIdx);
        } catch (e) {
            setError(e instanceof Error ? e.message : t('errCompleteStep'));
        } finally {
            setSaving(false);
        }
    };

    // ─── Finish ───
    const handleFinish = async () => {
        try {
            setSaving(true);
            setError(null);
            // The LAST step of the wizard, derived — this sent
            // `REVIEW_AND_FINISH` until #3332, a step this wizard does not
            // contain. It was accepted then only because the route's enum
            // still held six names; once the enum is the wizard's two, a
            // literal here would 400 and Finish would be unreachable, with
            // the failure surfacing as the generic `errFinish`.
            const last = STEPS[STEPS.length - 1].key;
            await apiFetch(apiUrl(tenantSlug, 'step'), 'POST', { step: last, action: 'complete' });
            await apiFetch(apiUrl(tenantSlug, 'finish'), 'POST');
            setSuccessBanner(true);
            setTimeout(() => {
                router.push(tenantHref('/dashboard'));
            }, 2000);
        } catch (e) {
            setError(e instanceof Error ? e.message : t('errFinish'));
        } finally {
            setSaving(false);
        }
    };

    // ─── Save & exit ───
    const handleSaveAndExit = async () => {
        const currentStepKey = STEPS[activeStepIdx].key;
        const stepLocalData = localData[currentStepKey] || {};
        if (Object.keys(stepLocalData).length > 0) {
            await handleSaveStep(currentStepKey, stepLocalData);
        }
        router.push(tenantHref('/dashboard'));
    };

    // ─── Update local step data ───
    const updateStepData = (step: StepKey, data: StepData) => {
        setLocalData(prev => ({ ...prev, [step]: { ...(prev[step] || {}), ...data } }));
        setUnsaved(prev => (prev.includes(step) ? prev : [...prev, step]));
    };

    // ─── Admin guard (must be after all hooks) ───
    if (!permissions.canAdmin) {
        return (
            <div className="flex items-center justify-center min-h-[60vh]">
                <Card className="text-center max-w-md">
                    <ShieldCheck className="w-12 h-12 text-content-subtle mx-auto mb-4" />
                    <Heading level={2} className="text-content-emphasis mb-2">{t('accessRestricted')}</Heading>
                    <p className="text-sm text-content-muted">{t('accessRestrictedDesc')}</p>
                </Card>
            </div>
        );
    }

    // ─── Loading skeleton ───
    if (loading) {
        return (
            <div className="space-y-section animate-fadeIn">
                <div className="h-8 w-48 bg-bg-default rounded animate-pulse" />
                <div className="grid grid-cols-1 lg:grid-cols-4 gap-section">
                    <div className="h-96 bg-bg-default/50 rounded-lg animate-pulse" />
                    <div className="lg:col-span-3 h-96 bg-bg-default/50 rounded-lg animate-pulse" />
                </div>
            </div>
        );
    }

    // ─── Success banner ───
    if (successBanner) {
        return (
            <div className="flex items-center justify-center min-h-[60vh] animate-fadeIn">
                <div className={cn(cardVariants({ density: 'spacious' }), 'text-center max-w-lg')}>
                    <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-bg-success-emphasis flex items-center justify-center">
                        <CheckCircle2 className="w-8 h-8 text-content-inverted" />
                    </div>
                    <Heading level={2} className="text-content-emphasis mb-2">{t('onboardingCompleteBang')}</Heading>
                    <p className="text-content-muted text-sm">{t('workspaceReady')}</p>
                    <div className="mt-4">
                        <Loader2 className="w-5 h-5 mx-auto text-brand-400 animate-spin" />
                    </div>
                </div>
            </div>
        );
    }

    // ─── Not started ───
    if (!state || state.status === 'NOT_STARTED') {
        return (
            <div className="flex items-center justify-center min-h-[60vh] animate-fadeIn">
                <div className={cn(cardVariants({ density: 'spacious' }), 'text-center max-w-lg')}>
                    <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-[var(--brand-default)] flex items-center justify-center">
                        <Sparkles className="w-8 h-8 text-content-inverted" />
                    </div>
                    <Heading level={2} className="text-content-emphasis mb-2">{t('welcome')}</Heading>
                    <p className="text-content-muted text-sm mb-6">{t('welcomeDesc')}</p>
                    <Button variant="primary" size="lg" onClick={handleStart} disabled={saving}>
                        {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                        {t('startSetup')}
                    </Button>
                </div>
            </div>
        );
    }

    // ─── Completed ───
    if (state.status === 'COMPLETED') {
        return (
            <div className="flex items-center justify-center min-h-[60vh] animate-fadeIn">
                <div className={cn(cardVariants({ density: 'spacious' }), 'text-center max-w-lg')}>
                    <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-bg-success-emphasis flex items-center justify-center">
                        <CheckCircle2 className="w-8 h-8 text-content-inverted" />
                    </div>
                    <Heading level={2} className="text-content-emphasis mb-2">{t('onboardingComplete')}</Heading>
                    <p className="text-content-muted text-sm mb-6">{t('onboardingCompleteDesc')}</p>
                    <Button variant="primary" size="lg" onClick={() => router.push(tenantHref('/dashboard'))}>
                        {t('goToDashboard')}
                    </Button>
                </div>
            </div>
        );
    }

    const currentStep = STEPS[activeStepIdx];
    const isComplete = (key: string) => state.completedSteps.includes(key);
    const isLast = activeStepIdx === STEPS.length - 1;

    return (
        <div className="space-y-default animate-fadeIn" data-testid="onboarding-wizard">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-compact">
                <div>
                    <Heading level={1}>{t('setupWizard')}</Heading>
                    <p className="text-content-muted text-sm mt-1">{t('setupWizardDesc')}</p>
                </div>
                <Button variant="ghost" size="sm" onClick={handleSaveAndExit}>
                    <Save className="w-3.5 h-3.5" /> {t('saveAndExit')}
                </Button>
            </div>

            {error && (
                <div className={cn(cardVariants({ density: 'compact' }), 'border-border-error text-sm text-content-error flex items-center gap-tight')}>
                    <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                    {error}
                    <button onClick={() => setError(null)} className="ml-auto text-content-error hover:text-content-emphasis text-xs">&times;</button>
                </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-4 gap-section">
                {/* ─── Progress Sidebar ─── */}
                <div className={cn(cardVariants({ density: 'none' }), 'overflow-hidden')}>
                    <div className="p-4 border-b border-border-subtle">
                        <p className="text-xs text-content-muted font-medium uppercase tracking-wider">{t('progress')}</p>
                        <div className="flex items-center gap-tight mt-2">
                            <div className="flex-1 bg-bg-default rounded-full h-2 overflow-hidden">
                                <div className="h-full bg-[var(--brand-default)] rounded-full transition-all duration-500"
                                    style={{ width: `${(state.completedSteps.length / STEPS.length) * 100}%` }} />
                            </div>
                            <span className="text-xs text-content-muted font-medium">{state.completedSteps.length}/{STEPS.length}</span>
                        </div>
                    </div>
                    <nav className="p-2">
                        {STEPS.map((step, i) => {
                            const Icon = step.icon;
                            const completed = isComplete(step.key);
                            const active = i === activeStepIdx;
                            return (
                                <button key={step.key}
                                    onClick={() => setActiveStepIdx(i)}
                                    data-testid={`step-nav-${step.key}`}
                                    className={`w-full flex items-center gap-compact px-3 py-2.5 rounded-lg text-sm transition-colors duration-150 ease-out ${
                                        active ? 'bg-brand-subtle text-content-emphasis font-medium' : 'text-content-muted hover:text-content-emphasis hover:bg-bg-muted/50'
                                    }`}
                                >
                                    <div className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 ${
                                        completed ? 'bg-bg-success' : active ? `bg-[var(--brand-default)]` : 'bg-bg-muted/50'
                                    }`}>
                                        {completed ? (
                                            <CheckCircle2 className="w-4 h-4 text-content-success" />
                                        ) : (
                                            <Icon className={`w-3.5 h-3.5 ${active ? 'text-content-inverted' : 'text-content-subtle'}`} />
                                        )}
                                    </div>
                                    <span className="truncate">{t(step.labelKey)}</span>
                                    {active && <ChevronRight className="w-3.5 h-3.5 ml-auto text-content-subtle" />}
                                </button>
                            );
                        })}
                    </nav>
                </div>

                {/* ─── Step Content ─── */}
                <div className="lg:col-span-3">
                    <div className={cardVariants({ density: 'none' })}>
                        <div className="p-5 border-b border-border-subtle flex items-center gap-compact">
                            <div className={`w-9 h-9 rounded-full bg-[var(--brand-default)] flex items-center justify-center`}>
                                <currentStep.icon className="w-4.5 h-4.5 text-content-inverted" />
                            </div>
                            <div>
                                <Heading level={2} className="text-content-emphasis">{t(currentStep.labelKey)}</Heading>
                                <p className="text-xs text-content-muted">{t('stepXofY', { current: activeStepIdx + 1, total: STEPS.length })}</p>
                            </div>
                            {isComplete(currentStep.key) && (
                                <StatusBadge variant="success" className="ml-auto">{t('completed')}</StatusBadge>
                            )}
                        </div>
                        <div className="p-5">
                            <StepContent
                                step={currentStep.key}
                                data={localData[currentStep.key] || {}}
                                onUpdate={(data) => updateStepData(currentStep.key, data)}
                            />
                        </div>
                        {/* Navigation footer */}
                        <div className="p-4 border-t border-border-subtle flex items-center justify-between gap-compact">
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setActiveStepIdx(Math.max(0, activeStepIdx - 1))}
                                disabled={activeStepIdx === 0}
                            >
                                <ChevronLeft className="w-3.5 h-3.5" /> {t('back')}
                            </Button>
                            <div className="flex items-center gap-tight">
                                {!isLast && (
                                    <Button
                                        variant="primary"
                                        onClick={() => handleCompleteStep(currentStep.key)}
                                        disabled={saving}
                                    >
                                        {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                                        {t('continue')} <ChevronRight className="w-3.5 h-3.5" />
                                    </Button>
                                )}
                                {isLast && (
                                    <Button
                                        variant="primary"
                                        size="lg"
                                        onClick={handleFinish}
                                        disabled={saving}
                                    >
                                        {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                                        {t('completeSetup')}
                                    </Button>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}

// ─── Step Content Components ───

/**
 * `step` is the NARROWED `StepKey` since #3332, which is the point.
 *
 * It was a loose `string` so the switch could keep arms for the retired
 * compliance steps whose components still lived below — unreachable, because
 * `activeStepIdx` indexes `STEPS` and `STEPS` has had two entries since the
 * teardown. Those arms and components are gone, and the type is now the
 * canonical union, so a step name this wizard cannot render is a compile
 * error rather than an `unknownStep` paragraph nobody will ever see.
 */
function StepContent({ step, data, onUpdate }: {
    step: StepKey;
    data: StepData;
    onUpdate: (d: StepData) => void;
}) {
    switch (step) {
        case 'COMPANY_PROFILE': return <CompanyProfileStep data={data} onUpdate={onUpdate} />;
        case 'TEAM_SETUP': return <TeamSetupStep data={data} onUpdate={onUpdate} />;
    }
}

// ─── COMPANY_PROFILE ───

function CompanyProfileStep({ data, onUpdate }: { data: StepData; onUpdate: (d: StepData) => void }) {
    const t = useTranslations('onboarding');
    const industryOptions = [
        { value: 'technology', label: t('industryTechnology') },
        { value: 'finance', label: t('industryFinance') },
        { value: 'healthcare', label: t('industryHealthcare') },
        { value: 'manufacturing', label: t('industryManufacturing') },
        { value: 'government', label: t('industryGovernment') },
        { value: 'energy', label: t('industryEnergy') },
        { value: 'retail', label: t('industryRetail') },
        { value: 'other', label: t('industryOther') },
    ];
    const sizeOptions = [
        { value: '1-50', label: t('size1') },
        { value: '51-200', label: t('size2') },
        { value: '201-1000', label: t('size3') },
        { value: '1000+', label: t('size4') },
    ];
    return (
        <div className="space-y-default max-w-lg animate-fadeIn">
            <p className="text-sm text-content-muted mb-4">{t('companyProfileIntro')}</p>
            <div>
                <label className="input-label">{t('companyName')}</label>
                <input className="input" placeholder={t('companyNamePlaceholder')} value={data.name || ''}
                    onChange={(e) => onUpdate({ name: e.target.value })} data-testid="company-name" />
            </div>
            <div>
                <label className="input-label">{t('industry')}</label>
                <Combobox
                    hideSearch
                    selected={industryOptions.find(o => o.value === (data.industry || '')) ?? null}
                    setSelected={(opt) => onUpdate({ industry: opt?.value ?? '' })}
                    options={industryOptions}
                    placeholder={t('selectIndustry')}
                    matchTriggerWidth
                />
            </div>
            <div className="grid grid-cols-2 gap-compact">
                <div>
                    <label className="input-label">{t('country')}</label>
                    <input className="input" placeholder={t('countryPlaceholder')} value={data.country || ''}
                        onChange={(e) => onUpdate({ country: e.target.value })} />
                </div>
                <div>
                    <label className="input-label">{t('companySize')}</label>
                    <Combobox
                        hideSearch
                        selected={sizeOptions.find(o => o.value === (data.size || '')) ?? null}
                        setSelected={(opt) => onUpdate({ size: opt?.value ?? '' })}
                        options={sizeOptions}
                        placeholder={t('selectPlaceholder')}
                        matchTriggerWidth
                    />
                </div>
            </div>
        </div>
    );
}

// ─── TEAM_SETUP ───

function TeamSetupStep({ data, onUpdate }: { data: StepData; onUpdate: (d: StepData) => void }) {
    const t = useTranslations('onboarding');
    const emails: string[] = data.inviteEmails || [];
    const [newEmail, setNewEmail] = useState('');

    const addEmail = () => {
        const email = newEmail.trim().toLowerCase();
        if (email && email.includes('@') && !emails.includes(email)) {
            onUpdate({ inviteEmails: [...emails, email] });
            setNewEmail('');
        }
    };

    // Epic 60 — same Enter-submit story as the asset input above.
    const { handleKeyDown: emailKeyDown } = useEnterSubmit({ onSubmit: addEmail });

    const removeEmail = (email: string) => {
        onUpdate({ inviteEmails: emails.filter(e => e !== email) });
    };

    return (
        <div className="space-y-default max-w-lg animate-fadeIn">
            <p className="text-sm text-content-muted mb-4">{t('teamIntro')}</p>
            <div className="flex gap-tight">
                <input className="input flex-1" placeholder={t('emailPlaceholder')} type="email" value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)} onKeyDown={emailKeyDown} data-testid="invite-email" />
                <Button variant="primary" onClick={addEmail}>{t('invite')}</Button>
            </div>
            {emails.length > 0 && (
                <div className="space-y-1">
                    {emails.map(e => (
                        <div key={e} className="flex items-center justify-between bg-bg-default/50 rounded-lg px-3 py-2 text-sm">
                            <div className="flex items-center gap-tight">
                                <Users className="w-3.5 h-3.5 text-content-subtle" />
                                <span className="text-content-emphasis">{e}</span>
                            </div>
                            <button onClick={() => removeEmail(e)} className="text-content-subtle hover:text-content-error text-xs">&times;</button>
                        </div>
                    ))}
                </div>
            )}
            <p className="text-xs text-content-subtle">{t('teamHint')}</p>
        </div>
    );
}

