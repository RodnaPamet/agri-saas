'use client';

/**
 * «Отвори запазеното копие» — the saved copy of ONE reported item (#3758).
 *
 * The copy is fetched only when the moderator asks, never with the queue: the
 * server records every opening (who, which notice) before it returns any text,
 * so reading a private message is always a deliberate, attributed act. The
 * panel says so before the button is pressed.
 *
 * The text lives in component state only — `apiGet`, not `useTenantSWR`, so it
 * never enters the persistent SWR cache — and «Скрий» drops it.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { apiGet } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';

import { EvidenceMedia, type EvidenceMediaWire } from './EvidenceMedia';

export interface NoticeEvidenceWire {
    state: 'captured' | 'not_captured';
    noticeId: string;
    subjectKind: string;
    subjectId: string;
    capturedAt: string | null;
    captureError: string | null;
    body: string | null;
    /** The live accounts behind the item; empty when there is none to offer. */
    accountIds: string[];
    /** The item's photo or voice note; null when it had none. */
    media: EvidenceMediaWire | null;
}

type Failure = 'UNRECORDED' | 'NOT_FOUND' | 'FAILED';

export function NoticeEvidencePanel({
    apiUrl,
    noticeId,
    onUseAccount,
}: {
    /** `useTenantApiUrl()`'s builder — a FUNCTION, never interpolated as a string. */
    apiUrl: (path: string) => string;
    noticeId: string;
    /** Fills the account field of this notice's decision. Decides nothing. */
    onUseAccount: (userId: string) => void;
}) {
    const t = useTranslations('moderationQueue.evidence');
    const [evidence, setEvidence] = React.useState<NoticeEvidenceWire | null>(null);
    const [failure, setFailure] = React.useState<Failure | null>(null);
    const [busy, setBusy] = React.useState(false);
    // Locale-aware, so a Bulgarian moderator reads a Bulgarian month.
    const { formatDateTime } = useDateFormat();
    // Focus follows the act: to the copy when it opens, back to the button
    // that opened it on «Скрий», so a keyboard or screen-reader user is not
    // left on a control that no longer exists.
    const copyRef = React.useRef<HTMLDivElement>(null);
    const openRef = React.useRef<HTMLButtonElement>(null);
    const returnFocus = React.useRef(false);

    React.useEffect(() => {
        if (evidence) copyRef.current?.focus();
        else if (returnFocus.current) {
            returnFocus.current = false;
            openRef.current?.focus();
        }
    }, [evidence]);

    async function open() {
        setBusy(true);
        setFailure(null);
        try {
            setEvidence(
                await apiGet<NoticeEvidenceWire>(
                    apiUrl(`/admin/moderation/notices/${encodeURIComponent(noticeId)}/snapshot`),
                ),
            );
        } catch (err) {
            const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
            if (code === 'MODERATION_EVIDENCE_UNRECORDED') setFailure('UNRECORDED');
            else if (code === 'MODERATION_NOTICE_NOT_FOUND') setFailure('NOT_FOUND');
            else setFailure('FAILED');
        } finally {
            setBusy(false);
        }
    }

    if (!evidence) {
        return (
            <div className="space-y-tight">
                <p className="text-content-muted">{t('recordedNote')}</p>
                {failure ? (
                    <InlineNotice variant={failure === 'NOT_FOUND' ? 'warning' : 'error'}>
                        {t(`failure.${failure}`)}
                    </InlineNotice>
                ) : null}
                <Button
                    ref={openRef}
                    variant="secondary"
                    disabled={busy}
                    onClick={open}
                    id={`evidence-open-${noticeId}`}
                >
                    {t('open')}
                </Button>
            </div>
        );
    }

    return (
        <div
            ref={copyRef}
            tabIndex={-1}
            id={`evidence-copy-${noticeId}`}
            className="space-y-tight rounded-lg border border-border-subtle p-default"
        >
            {evidence.state === 'captured' ? (
                <>
                    <p className="text-content-muted">
                        {t('capturedAt', { at: formatDateTime(evidence.capturedAt ?? '') })}
                    </p>
                    <p className="whitespace-pre-wrap break-words">{evidence.body}</p>
                </>
            ) : (
                <InlineNotice variant="warning">
                    {t('notCaptured', { reason: evidence.captureError ?? '' })}
                </InlineNotice>
            )}
            {evidence.media ? (
                <EvidenceMedia
                    url={apiUrl(`/admin/moderation/notices/${encodeURIComponent(noticeId)}/snapshot/media`)}
                    media={evidence.media}
                />
            ) : null}
            {/* #3850 — the ids «Спиране на акаунта» asks for. */}
            {evidence.accountIds.length > 0 ? (
                <div className="space-y-tight">
                    <p className="text-content-muted">{t('accounts')}</p>
                    <ul className="space-y-tight">
                        {evidence.accountIds.map((id) => (
                            <li key={id} className="flex flex-wrap items-center gap-tight">
                                <span className="break-all">{id}</span>
                                <Button variant="secondary" onClick={() => onUseAccount(id)}>
                                    {t('useAccount')}
                                </Button>
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}
            <Button
                variant="ghost"
                onClick={() => {
                    returnFocus.current = true;
                    setEvidence(null);
                }}
            >
                {t('hide')}
            </Button>
        </div>
    );
}
