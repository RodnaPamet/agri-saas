'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { signOutAndPurge } from '@/lib/auth/sign-out';

export interface AccessKeyFormProps {
    /** Already sanitised by the page — never interpolate a raw query value. */
    next: string;
}

/**
 * The key, and the way out (#3463). After a key is spent the session is
 * refreshed — `accessPending` is a JWT claim the `jwt` callback re-reads while
 * it is on — and the person goes where they were heading.
 */
export function AccessKeyForm({ next }: AccessKeyFormProps) {
    const t = useTranslations('accessKey');
    const router = useRouter();
    const [key, setKey] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function submit(event: React.FormEvent) {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
            const res = await fetch('/api/auth/access-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key }),
            });
            if (!res.ok) {
                const data = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
                setError(
                    data?.error?.code === 'ACCESS_KEY_INVALID'
                        ? t('invalid')
                        : res.status === 429
                          ? t('tooMany')
                          : t('failed'),
                );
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
        <form onSubmit={submit} className="space-y-default">
            {error && <InlineNotice variant="error">{error}</InlineNotice>}
            <FormField label={t('label')} required>
                <Input
                    name="access-key"
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    enterKeyHint="go"
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                    required
                    placeholder={t('placeholder')}
                    className="font-mono tracking-wider"
                />
            </FormField>
            <Button type="submit" variant="primary" size="sm" className="w-full" disabled={busy || !key.trim()}>
                {busy ? t('working') : t('submit')}
            </Button>
            {/* The way out: nobody is held between a page and a session they
                cannot drop. */}
            <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full"
                disabled={busy}
                onClick={() => signOutAndPurge({ callbackUrl: '/' })}
            >
                {t('signOut')}
            </Button>
        </form>
    );
}
