'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { AgeDeclarationCheckbox } from '@/components/auth/AgeDeclarationCheckbox';
import { signOutAndPurge } from '@/lib/auth/sign-out';

export interface ConfirmAgeFormProps {
    /** Already sanitised by the page — never interpolate a raw query value. */
    next: string;
}

/**
 * Declare, or sign out (OD33).
 *
 * The accept-terms form's shape: no third option, because "continue without
 * declaring" is the state the hold exists to end, and a way out so nobody is
 * held between a page and a session they cannot drop.
 *
 * `agePending` is a JWT claim the `jwt` callback re-reads while it is on, so
 * the session is refreshed BEFORE navigating — a bare push would bounce
 * straight back here through the Edge.
 */
export function ConfirmAgeForm({ next }: ConfirmAgeFormProps) {
    const t = useTranslations('confirmAge');
    const router = useRouter();
    const [confirmed, setConfirmed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function submit() {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch('/api/auth/confirm-age', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ageConfirmed: true }),
            });
            if (!res.ok) {
                setError(t('failed'));
                setBusy(false);
                return;
            }
            const { getSession } = await import('next-auth/react');
            await getSession();
            router.push(next);
            router.refresh();
        } catch {
            setError(t('failed'));
            setBusy(false);
        }
    }

    return (
        <div className="space-y-default">
            {error && <InlineNotice variant="error">{error}</InlineNotice>}

            <AgeDeclarationCheckbox
                id="confirm-age"
                checked={confirmed}
                onChange={setConfirmed}
                disabled={busy}
            />

            <Button
                variant="primary"
                size="sm"
                className="w-full"
                disabled={busy || !confirmed}
                onClick={submit}
            >
                {busy ? t('working') : t('submit')}
            </Button>

            <Button
                variant="ghost"
                size="sm"
                className="w-full"
                disabled={busy}
                onClick={() => signOutAndPurge({ callbackUrl: '/' })}
            >
                {t('decline')}
            </Button>
        </div>
    );
}
