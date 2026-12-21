'use client';

import { useId, useState, type FormEvent } from 'react';

import { buttonVariants } from '@/components/ui/button-variants';
import { cn } from '@/lib/cn';

/**
 * «Сигнализирай» on the public farm page — owner ruling 2026-12-21.
 *
 * A DSA Art 16 notice about a farm page, through the ANONYMOUS route
 * (`POST /api/public/notices`), because the page is public content and the
 * visitor usually has no account. `subjectKind: 'PROFILE'` and the subject id
 * is the page's own HANDLE — taken from the projection by the server page,
 * never from the request path, for the reason the share kit gives.
 *
 * ## Why this imports almost nothing
 *
 * It renders on `/f/[handle]`, which the Lighthouse `public-farm` leg checks
 * for provider-only libraries (`check-public-chunk-payload.mjs`) — the same
 * constraint `ShareKitPanel` documents. So: labels arrive as STRINGS resolved
 * server-side; a native `<details>` disclosure instead of `<Modal>` (Radix);
 * native radios instead of `<Combobox>` (cmdk); a plain `fetch` instead of
 * `apiPost`; and the "sent" state is the panel's own text rather than a toast.
 *
 * ## What it discloses: nothing
 *
 * The route answers `{ id, status }` whether or not the handle is live, and
 * this panel says the same «изпратен» either way. It never reports what the
 * moderator will find.
 */

/** The categories that make sense for a PAGE. `MISLEADING_LISTING` is a
 *  listing's case and is left out; every value is in `REPORT_REASON_CODES`. */
export const PROFILE_REPORT_REASONS = [
    'ILLEGAL_CONTENT',
    'SCAM_OR_FRAUD',
    'SPAM',
    'HARASSMENT_OR_HATE',
    'INTELLECTUAL_PROPERTY',
    'PERSONAL_DATA',
    'OTHER',
] as const;
export type ProfileReportReason = (typeof PROFILE_REPORT_REASONS)[number];

export interface PublicProfileReportLabels {
    trigger: string;
    intro: string;
    reasonLabel: string;
    reasons: Record<ProfileReportReason, string>;
    detailLabel: string;
    detailHint: string;
    submit: string;
    sending: string;
    sent: string;
    failed: string;
}

export function PublicProfileReport({
    handle,
    labels,
    className,
}: {
    handle: string;
    labels: PublicProfileReportLabels;
    className?: string;
}) {
    const id = useId();
    const [reason, setReason] = useState<ProfileReportReason | null>(null);
    const [detail, setDetail] = useState('');
    const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');

    async function submit(e: FormEvent) {
        e.preventDefault();
        if (!reason || state === 'sending') return;
        setState('sending');
        try {
            const res = await fetch('/api/public/notices', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    subjectKind: 'PROFILE',
                    subjectId: handle,
                    reasonCode: reason,
                    detail: detail.trim() || null,
                }),
            });
            setState(res.ok ? 'sent' : 'failed');
        } catch {
            setState('failed');
        }
    }

    return (
        <details className={cn('text-sm', className)} data-testid="public-farm-report">
            <summary className="cursor-pointer text-content-muted underline-offset-2 hover:underline">
                {labels.trigger}
            </summary>
            {state === 'sent' ? (
                <p role="status" className="mt-default text-content-subtle">
                    {labels.sent}
                </p>
            ) : (
                <form onSubmit={submit} className="mt-default space-y-default">
                    <p className="text-content-subtle">{labels.intro}</p>
                    <fieldset className="space-y-tight">
                        <legend className="font-medium text-content-default">
                            {labels.reasonLabel}
                        </legend>
                        {PROFILE_REPORT_REASONS.map((code) => (
                            <label key={code} className="flex items-center gap-tight">
                                <input
                                    type="radio"
                                    name={`${id}-reason`}
                                    value={code}
                                    checked={reason === code}
                                    onChange={() => setReason(code)}
                                />
                                <span>{labels.reasons[code]}</span>
                            </label>
                        ))}
                    </fieldset>
                    <div className="space-y-tight">
                        <label htmlFor={`${id}-detail`} className="block font-medium text-content-default">
                            {labels.detailLabel}
                        </label>
                        <textarea
                            id={`${id}-detail`}
                            value={detail}
                            onChange={(e) => setDetail(e.target.value)}
                            maxLength={4000}
                            rows={3}
                            className="w-full rounded-md border border-border-subtle bg-bg-default p-tight text-content-default"
                        />
                        <p className="text-xs text-content-subtle">{labels.detailHint}</p>
                    </div>
                    {state === 'failed' && (
                        <p role="alert" className="text-content-error">
                            {labels.failed}
                        </p>
                    )}
                    <button
                        type="submit"
                        disabled={!reason || state === 'sending'}
                        className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                    >
                        {state === 'sending' ? labels.sending : labels.submit}
                    </button>
                </form>
            )}
        </details>
    );
}
