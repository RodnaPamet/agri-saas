'use client';

/**
 * «Пиши» — open a direct conversation with a farm (#3861), as on the iPhone.
 *
 * Pressing it is what opens the conversation, never arriving at the screen
 * that holds it: `POST /api/social/conversations` is idempotent per pair of
 * people and spends one of five an hour. The conversation it returns has no
 * message yet, and one without a message is not in anybody's inbox, so
 * somebody who presses and thinks better of it has bothered nobody.
 *
 * The path is LITERAL, not `useTenantApiUrl()`: a conversation belongs to two
 * people and no farm, and the policies key on `app.user_id` (#1664).
 *
 * The recipient is the farm's owner, whom the server finds. A farm that is
 * not published, one with no owner and one whose owner has blocked you are the
 * same refusal, and get the same sentence here.
 */
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { apiPost, ApiClientError, API_TIMEOUT_CODE, isOfflineError } from '@/lib/api-client';

export function MessageFarmButton({
    handle,
    tenantSlug,
    label,
    variant = 'primary',
    className,
}: {
    handle: string;
    /** The farm the writer speaks as. */
    tenantSlug: string;
    /** «Пиши на {farm}», where the farm is not named beside the button. */
    label?: string;
    variant?: 'primary' | 'secondary';
    className?: string;
}) {
    const t = useTranslations('messageFarm');
    const router = useRouter();
    // A ref as well: two taps in one frame both see the old state.
    const inFlight = useRef(false);
    const [opening, setOpening] = useState(false);
    const [error, setError] = useState<string | null>(null);

    function sentenceFor(err: unknown): string {
        if (isOfflineError(err)) return t('offline');
        if (!(err instanceof ApiClientError) || err.code === API_TIMEOUT_CODE || err.status >= 500) {
            return t('failed');
        }
        if (err.code === 'RATE_LIMITED') {
            return err.retryAfterSeconds
                ? t('limit', { minutes: Math.max(1, Math.ceil(err.retryAfterSeconds / 60)) })
                : t('limitNoTime');
        }
        // Every other refusal carries its own sentence, in this person's language.
        return err.status === 404 || err.code === 'UNKNOWN' ? t('failed') : err.message;
    }

    async function open() {
        if (inFlight.current) return;
        inFlight.current = true;
        setOpening(true);
        setError(null);
        try {
            const { conversationId, state } = await apiPost<{
                conversationId: string;
                state: 'REQUEST' | 'ACCEPTED' | 'DECLINED';
            }>('/api/social/conversations', { handle, tenantSlug });
            // Declined is final: nothing can be sent there by either side, so
            // it is not opened, and gets the sentence a not-found gets.
            if (state === 'DECLINED') {
                setError(t('failed'));
                inFlight.current = false;
                setOpening(false);
                return;
            }
            // Left busy: the next screen replaces this one.
            router.push(`/t/${tenantSlug}/exchange/threads/dm/${encodeURIComponent(conversationId)}`);
        } catch (err) {
            setError(sentenceFor(err));
            inFlight.current = false;
            setOpening(false);
        }
    }

    return (
        <div className={className}>
            <Button
                variant={variant}
                size="sm"
                // A registered name is long: cut short rather than off the phone.
                className="max-w-full"
                loading={opening}
                onClick={() => void open()}
            >
                {label ?? t('write')}
            </Button>
            {error ? (
                <p role="alert" className="mt-2 text-sm text-content-error">
                    {error}
                </p>
            ) : null}
        </div>
    );
}
