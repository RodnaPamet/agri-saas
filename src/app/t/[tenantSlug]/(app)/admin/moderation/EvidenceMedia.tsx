'use client';

/**
 * The saved photo or voice note of ONE reported item (#3758, part 2).
 *
 * Fetched only on its own press, never with the text: the server records it as
 * a separate opening before it sends a byte. It lives in component state, so
 * «Скрий» drops it with the rest of the copy.
 */
import Image from 'next/image';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { parseApiError } from '@/lib/api-client';
import { readAsDataUrl } from '@/lib/image/read-as-data-url';

import { EvidenceVoiceNote } from './EvidenceVoiceNote';

export interface EvidenceMediaWire {
    kind: 'photo' | 'voice';
    durationMs: number | null;
    captureError: string | null;
}

type Opened = { photo: string } | { recording: Blob };
type Failure = 'UNRECORDED' | 'NOT_FOUND' | 'MISSING' | 'FAILED';

const FAILURE_BY_CODE: Record<string, Failure> = {
    MODERATION_EVIDENCE_UNRECORDED: 'UNRECORDED',
    MODERATION_NOTICE_NOT_FOUND: 'NOT_FOUND',
    MODERATION_EVIDENCE_MEDIA_NOT_FOUND: 'MISSING',
};

export function EvidenceMedia({ url, media }: { url: string; media: EvidenceMediaWire }) {
    const t = useTranslations('moderationQueue.evidence');
    const [opened, setOpened] = React.useState<Opened | null>(null);
    const [failure, setFailure] = React.useState<Failure | null>(null);
    const [busy, setBusy] = React.useState(false);
    const voice = media.kind === 'voice';
    // The button that was pressed is gone once the file is shown, so focus
    // moves to what replaced it, as it does when the copy itself opens.
    const shownRef = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        if (opened) shownRef.current?.focus();
    }, [opened]);

    if (media.captureError) {
        return (
            <InlineNotice variant="warning">
                {t(voice ? 'media.voiceFailed' : 'media.photoFailed', { reason: media.captureError })}
            </InlineNotice>
        );
    }

    async function open() {
        setBusy(true);
        setFailure(null);
        try {
            const res = await fetch(url, { cache: 'no-store' });
            if (!res.ok) {
                setFailure(FAILURE_BY_CODE[(await parseApiError(res)).code] ?? 'FAILED');
                return;
            }
            const file = await res.blob();
            setOpened(voice ? { recording: file } : { photo: await readAsDataUrl(file) });
        } catch {
            setFailure('FAILED');
        } finally {
            setBusy(false);
        }
    }

    if (opened) {
        return (
            <div ref={shownRef} tabIndex={-1}>
                {'photo' in opened ? (
                    <Image
                        src={opened.photo}
                        alt={t('media.photoAlt')}
                        width={640}
                        height={640}
                        unoptimized
                        className="block h-auto max-h-96 w-auto max-w-full rounded-md object-contain"
                    />
                ) : (
                    <EvidenceVoiceNote recording={opened.recording} label={t('media.voiceLabel')} />
                )}
            </div>
        );
    }

    return (
        <div className="space-y-tight">
            <p className="text-content-muted">
                {voice
                    ? t('media.voice', { seconds: Math.max(1, Math.round((media.durationMs ?? 0) / 1000)) })
                    : t('media.photo')}
            </p>
            {failure ? <InlineNotice variant="error">{t(`failure.${failure}`)}</InlineNotice> : null}
            <Button variant="secondary" disabled={busy} onClick={open}>
                {t(voice ? 'media.openVoice' : 'media.openPhoto')}
            </Button>
        </div>
    );
}
