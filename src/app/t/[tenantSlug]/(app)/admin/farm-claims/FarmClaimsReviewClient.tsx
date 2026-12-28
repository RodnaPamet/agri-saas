'use client';

/**
 * «Потвърждаване на стопанства» — the review queue (#2963).
 *
 * ## There is no «Одобри» button, and that is the design
 *
 * `verifyFarmClaim` takes *"the ЕИК the reviewer found in the register. Never
 * read from the row."* The claim stores `eikHash` and no endpoint returns a
 * number, so the reviewer looks the farm up in the commercial register
 * independently and types what they find; the server checks it against the
 * hash.
 *
 * Since #3862 the row shows what the register calls the company, to compare with
 * the farm's name. It is a hint, not evidence: the number is still theirs to find.
 *
 * A one-click approve would let somebody promote a claim without doing the
 * lookup, which is the single thing that input shape exists to prevent. So the
 * control on each row is an ЕИК FIELD. #2963 as filed called the evidence
 * question open — it was answered in P3.4, and this is what the answer looks
 * like on a screen.
 *
 * A УРН claim (OD76) is the same with one difference: there is no register, so
 * the number comes off a document the farmer emailed, and the KIND of document
 * is recorded with it. Never what else was on it.
 *
 * ## The outcomes are not two
 *
 * A reviewer has to tell at least three of them apart:
 *
 *   - `EIK_MISMATCH` — the number does not match what this farm claimed. Their
 *     problem or a typo; re-check and try again.
 *   - `DISPUTED_COLLISION` — another farm already holds a VERIFIED claim on
 *     this number, and THIS claim is now DISPUTED. Not a typo, not retryable, and
 *     it needs a human decision between two farms.
 *   - `EIK_INVALID` — the checksum fails, so it was refused before any lookup.
 *     Nothing was touched.
 *
 * Collapsing those into "could not verify" would make a two-farm collision
 * look like a mistyped digit, which is the one confusion with a wrong remedy
 * attached.
 *
 * `ALREADY_VERIFIED` is a SUCCESS, not an error: the usecase is idempotent and
 * a double submit must not read as a failure.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import type {
    ClaimForReview,
    VerifyOutcome,
    disputeFarmClaim,
    reopenFarmClaim,
} from '@/app-layer/usecases/farm-identity-review';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form-field';
import { ErrorState } from '@/components/ui/error-state';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusBadge } from '@/components/ui/status-badge';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { Heading } from '@/components/ui/typography';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { useDateFormat } from '@/lib/i18n/use-date-format';

type ClaimWire = Pick<
    ClaimForReview,
    'id' | 'tenantName' | 'tenantSlug' | 'status' | 'kind' | 'documentSeen' | 'claimant' | 'owners'
> & { createdAt: string; registeredCompany: { name: string; closed: boolean; asOf: string } | null };

/** What the server can answer, plus a request that got no answer at all. */
export type Outcome =
    | VerifyOutcome['result']
    | Awaited<ReturnType<typeof disputeFarmClaim>>['result']
    | Awaited<ReturnType<typeof reopenFarmClaim>>['result']
    | 'FAILED';

/**
 * Which outcomes are a success for the reviewer, not an error.
 *
 * `ALREADY_VERIFIED` is in here because the usecase is idempotent and a double
 * submit must not read as a failure. `DISPUTED` is in here because refusing a
 * claim IS the reviewer succeeding at the thing they set out to do — rendering
 * it as a warning would make the refusal path feel like a malfunction, which
 * is the same bias the missing control created.
 */
const SUCCEEDED: ReadonlySet<Outcome> = new Set<Outcome>([
    'VERIFIED', 'ALREADY_VERIFIED', 'DISPUTED', 'REOPENED', 'WITHDRAWN',
]);

/**
 * Answers that leave the claim as the screen shows it: a typed number to
 * correct, or a request to repeat. After any other the list is out of date. A
 * `DISPUTED_COLLISION` in particular has just CHANGED this claim's status, and
 * a queue still showing it as PENDING would invite a second attempt that cannot
 * succeed.
 */
const NOTHING_CHANGED: ReadonlySet<Outcome> = new Set<Outcome>([
    'EIK_MISMATCH', 'EIK_INVALID', 'URN_MISMATCH', 'URN_INVALID', 'URN_LOOKS_LIKE_EGN',
    'WRONG_NUMBER_KIND', 'REASON_LOOKS_LIKE_EGN', 'FAILED',
]);

/** Answers after which the emailed document has done its work. */
const DOCUMENT_USED: ReadonlySet<Outcome> = new Set<Outcome>(['VERIFIED', 'DISPUTED', 'DISPUTED_COLLISION']);


/** The three reachable statuses, in queue-then-resolved order. */
const STATUS_OPTIONS: readonly ClaimWire['status'][] = ['PENDING', 'VERIFIED', 'DISPUTED'];

const STATUS_TONE: Record<ClaimWire['status'], 'warning' | 'success' | 'error'> = {
    PENDING: 'warning',
    VERIFIED: 'success',
    DISPUTED: 'error',
};

const DOCUMENTS = [
    'DFZ_DOCUMENT', 'REGISTRATION_CARD', 'OTHER_OFFICIAL_DOCUMENT',
] as const satisfies readonly NonNullable<ClaimWire['documentSeen']>[];

export function FarmClaimsReviewClient({ tenantSlug }: { tenantSlug: string }) {
    const t = useTranslations('farmClaims');
    const url = useTenantApiUrl();

    const [status, setStatus] = React.useState<ClaimWire['status']>('PENDING');
    const { data, error, isLoading, mutate } = useTenantSWR<{ claims: ClaimWire[] }>(
        `/admin/farm-claims?status=${status}`,
    );
    const [outcome, setOutcome] = React.useState<{ claim: ClaimWire; result: Outcome } | null>(null);

    const claims = data?.claims ?? [];

    /** Resolves to whether the claim changed, which is when a typed value is spent. */
    const decide = React.useCallback<Decide>(
        async (claim, action, body) => {
            setOutcome(null);
            let result: Outcome;
            try {
                // `fetch`, not `apiPost`: the server says WHICH refusal it was in
                // the body of a 4xx, and the error `apiPost` throws leaves it out.
                const res = await fetch(url(`/admin/farm-claims/${encodeURIComponent(claim.id)}/${action}`), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                });
                result = ((await res.json()) as { result?: Outcome }).result ?? 'FAILED';
            } catch {
                result = 'FAILED';
            }
            setOutcome({ claim, result });
            if (NOTHING_CHANGED.has(result)) return false;
            await mutate();
            return true;
        },
        [mutate, url],
    );

    // Shown on the claim, or above the list once the decision has moved the
    // claim out of it: otherwise the answer would vanish with the row.
    const outcomeIsListed = claims.some((c) => c.id === outcome?.claim.id);

    return (
        <ListPageShell>
            <ListPageShell.Header>
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbAdmin'), href: `/t/${tenantSlug}/admin` },
                        { label: t('breadcrumbCurrent') },
                    ]}
                    className="mb-1"
                />
                <Heading level={1}>{t('title')}</Heading>
                {/*
                  * The instruction is the screen's whole point: the reviewer
                  * must find the number themselves. Without it the field reads
                  * as a confirmation step for a number they are expected to
                  * have been shown somewhere.
                  */}
                <InlineNotice variant="info">{t('howToVerify')}</InlineNotice>
                {outcome && !outcomeIsListed ? (
                    <InlineNotice variant={SUCCEEDED.has(outcome.result) ? 'success' : 'warning'} className="mt-2">
                        {`${outcome.claim.tenantName ?? t('tenantGone')}: ${t(`outcome.${outcome.result}`)}`}
                        {outcome.claim.kind === 'URN' && DOCUMENT_USED.has(outcome.result) ? ` ${t('deleteDocument')}` : null}
                    </InlineNotice>
                ) : null}
            </ListPageShell.Header>
            <ListPageShell.Body>
                <div className="min-h-0 flex-1 space-y-default overflow-y-auto pr-1">
                    {/*
                      * `<ToggleGroup>`, not three buttons. Epic 60's rule is
                      * explicit — never hand-roll a segmented filter row —
                      * and my first draft did, with the active one as
                      * `variant="primary"`. `primary-action-budget` caught it,
                      * correctly: a screen with five primary buttons has no
                      * primary action, and a filter is a selection rather
                      * than an action at all.
                      */}
                    <ToggleGroup
                        options={STATUS_OPTIONS.map((value) => ({
                            value,
                            label: t(`status.${value}`),
                        }))}
                        selected={status}
                        selectAction={(value) => {
                            setOutcome(null);
                            setStatus(value as ClaimWire['status']);
                        }}
                        ariaLabel={t('filterAria')}
                    />

                    {error ? (
                        <ErrorState description={t('loadError')} onRetry={() => void mutate()} />
                    ) : isLoading && claims.length === 0 ? (
                        <div className="space-y-default" aria-busy="true">
                            {[0, 1].map((i) => (
                                <Skeleton key={i} className="h-24 w-full rounded-lg" />
                            ))}
                        </div>
                    ) : claims.length === 0 ? (
                        <EmptyState variant="no-records" title={t(`empty.${status}`)} />
                    ) : (
                        claims.map((c) => (
                            <ClaimCard
                                key={c.id}
                                claim={c}
                                decide={decide}
                                outcome={outcome?.claim.id === c.id ? outcome.result : null}
                            />
                        ))
                    )}
                </div>
            </ListPageShell.Body>
        </ListPageShell>
    );
}

type Decide = (
    claim: ClaimWire,
    action: 'verify' | 'dispute' | 'reopen',
    body: Record<string, string>,
) => Promise<boolean>;

function ClaimCard({ claim: c, decide, outcome }: { claim: ClaimWire; decide: Decide; outcome: Outcome | null }) {
    const t = useTranslations('farmClaims');
    const { formatDate } = useDateFormat();

    const [number, setNumber] = React.useState('');
    const [documentSeen, setDocumentSeen] = React.useState('');
    const [reason, setReason] = React.useState('');
    // The reason form is closed by default: a reason box sitting beside every
    // number field would present refusal as the equally-likely option on every
    // row, and most claims are ordinary.
    const [asking, setAsking] = React.useState(false);
    const [busy, setBusy] = React.useState(false);

    async function send(action: Parameters<Decide>[1], body: Record<string, string>) {
        setBusy(true);
        try {
            if (!(await decide(c, action, body))) return;
            setNumber('');
            setDocumentSeen('');
            setReason('');
            setAsking(false);
        } finally {
            setBusy(false);
        }
    }

    const isUrn = c.kind === 'URN';
    const typed = number.trim();
    const why = reason.trim();
    // Taking back a confirmed УРН is the same act on a claim that had passed.
    const withdrawing = c.status === 'VERIFIED' && isUrn;
    const reopening = c.status === 'DISPUTED' || withdrawing;
    const decidable = c.status === 'PENDING' || reopening;
    // The claimant is usually an owner too; one line for one person.
    const otherOwners = c.owners.filter((o) => o.email !== c.claimant?.email);

    return (
        <div className="space-y-default rounded-lg border border-border-subtle p-4">
            <div className="flex flex-wrap items-center gap-default">
                <span className="font-medium text-content-emphasis">
                    {/*
                      * A deleted tenant leaves the claim behind — `tenantName`
                      * is nullable for exactly that — and a blank row would
                      * read as a rendering fault.
                      */}
                    {c.tenantName ?? t('tenantGone')}
                </span>
                <StatusBadge variant="neutral">{t(`kind.${c.kind}`)}</StatusBadge>
                <StatusBadge variant={STATUS_TONE[c.status]}>{t(`status.${c.status}`)}</StatusBadge>
                <span className="text-xs text-content-muted">
                    {t('claimedOn', { date: formatDate(c.createdAt) })}
                </span>
            </div>
            {c.registeredCompany ? (
                <p className="flex flex-wrap items-center gap-default text-sm">
                    <span>
                        {t('registeredName')}: <span className="font-medium text-content-emphasis">{c.registeredCompany.name}</span>
                    </span>
                    {c.registeredCompany.closed ? <StatusBadge variant="warning">{t('registeredClosed')}</StatusBadge> : null}
                    <span className="text-xs text-content-muted">
                        {t('registeredAsOf', { date: formatDate(c.registeredCompany.asOf) })}
                    </span>
                </p>
            ) : c.status === 'PENDING' && !isUrn ? (
                <p className="text-sm text-content-muted">{t('registeredNone')}</p>
            ) : null}
            <div className="text-xs text-content-muted">
                <p>
                    {t('slug')}: {c.tenantSlug ?? '—'}
                </p>
                {c.claimant ? <ContactLine label={t('claimant')} person={c.claimant} /> : null}
                {otherOwners.map((o) => (
                    <ContactLine key={o.email} label={t('owner')} person={o} />
                ))}
                {c.documentSeen ? (
                    <p>
                        {t('documentSeen')}: <span>{t(`document.${c.documentSeen}`)}</span>
                    </p>
                ) : null}
            </div>

            {c.status === 'PENDING' ? (
                <>
                    {/*
                      * `<FormField>`, not a hand-written <label>. Epic 55's
                      * rule is to wrap every field with it, and
                      * `formfield-coverage` budgets raw labels for exactly this
                      * reason.
                      */}
                    <FormField
                        label={t(isUrn ? 'urnLabel' : 'eikLabel')}
                        description={t(isUrn ? 'urnHint' : 'eikHint')}
                    >
                        <Input
                            id={`number-${c.id}`}
                            value={number}
                            onChange={(e) => setNumber(e.target.value)}
                            inputMode="numeric"
                            autoComplete="off"
                            maxLength={isUrn ? 40 : 32}
                        />
                    </FormField>
                    {isUrn ? (
                        <FormField label={t('documentLabel')}>
                            <RadioGroup
                                value={documentSeen}
                                onValueChange={setDocumentSeen}
                                className="gap-0 md:flex md:flex-wrap md:gap-section"
                            >
                                {DOCUMENTS.map((value) => (
                                    <Label
                                        key={value}
                                        className="flex items-center gap-compact font-normal pointer-coarse:min-h-11"
                                    >
                                        <RadioGroupItem value={value} />
                                        {t(`document.${value}`)}
                                    </Label>
                                ))}
                            </RadioGroup>
                        </FormField>
                    ) : null}
                </>
            ) : null}

            {decidable ? (
                <div className="flex flex-wrap gap-tight">
                    {c.status === 'PENDING' ? (
                        <Button
                            variant="primary"
                            onClick={() =>
                                void send('verify', isUrn ? { urn: typed, documentSeen } : { eik: typed })
                            }
                            disabled={busy || !typed || (isUrn && !documentSeen)}
                        >
                            {t('verify')}
                        </Button>
                    ) : null}
                    {/*
                      * SECONDARY, and it opens a form rather than acting. The
                      * refusal path must be no harder than the approval path —
                      * the usecase's own argument for not requiring a number
                      * here — but it still asks for a reason, because both this
                      * and the collision case leave `status = DISPUTED` and the
                      * row cannot otherwise say which happened. Not a danger
                      * action: a claim can always be returned for review and
                      * decided again.
                      */}
                    <Button variant="secondary" onClick={() => setAsking((open) => !open)} disabled={busy}>
                        {t(reopening ? 'reopen' : 'dispute')}
                    </Button>
                </div>
            ) : null}

            {decidable && asking ? (
                <div className="space-y-tight rounded-lg border border-border-subtle p-4">
                    {withdrawing ? <p className="text-sm">{t('withdrawHint')}</p> : null}
                    {/*
                      * «Not shown to the farm» rides the FormField's
                      * `description` rather than a loose <p>: it is helper text
                      * for that field, and the primitive ties it to the input
                      * for a screen reader, which a sibling paragraph does not.
                      */}
                    <FormField
                        label={t(reopening ? 'reopenReasonLabel' : 'reasonLabel')}
                        description={t('reasonNotShown')}
                    >
                        <Input
                            id={`reason-${c.id}`}
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            autoComplete="off"
                            maxLength={500}
                        />
                    </FormField>
                    <Button
                        variant="primary"
                        onClick={() => void send(reopening ? 'reopen' : 'dispute', { reason: why })}
                        disabled={busy || !why}
                    >
                        {t(reopening ? 'confirmReopen' : 'confirmDispute')}
                    </Button>
                </div>
            ) : null}

            {outcome ? (
                <InlineNotice variant={SUCCEEDED.has(outcome) ? 'success' : 'warning'}>
                    {t(`outcome.${outcome}`)}
                </InlineNotice>
            ) : null}
        </div>
    );
}

function ContactLine({ label, person }: { label: string; person: ClaimWire['owners'][number] }) {
    return (
        <p>
            {label}: {person.name}{' '}
            <a
                href={`mailto:${person.email}`}
                className="inline-flex items-center break-all underline hover:text-content-emphasis pointer-coarse:min-h-11"
            >
                {person.email}
            </a>
        </p>
    );
}
