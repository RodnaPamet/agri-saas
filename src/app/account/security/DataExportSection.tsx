'use client';

/**
 * «Изтеглете данните си» — the web control for `GET /api/account/export`.
 *
 * The privacy notice tells people, in both languages, that they can download
 * everything held about them "from your account settings", and the route has
 * existed since P5.6. Nothing on the web called it, and the iOS app leaves the
 * export to the web on purpose, so the notice was promising a control nobody
 * could press. The text above the button is the notice's own
 * (`privacy.exportBody`), so the screen and the notice cannot drift.
 *
 * ## One request per press
 *
 * The route allows 5 exports an hour per person (`EMAIL_DISPATCH_LIMIT`,
 * enforced inline). The button is disabled from the first click until the
 * answer arrives, so a double click sends one request and costs one of the
 * five. A 429 says when to try again, from `Retry-After`.
 *
 * ## The file
 *
 * The response is the JSON itself with `Content-Disposition: attachment`; it
 * is saved through a blob link under the name the server gives (no user id in
 * it), falling back to the same name if the header cannot be read.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Heading } from '@/components/ui/typography';
import { SIGN_IN_AGAIN_HREF } from '@/components/account/SoleOwnerFarms';
import { SecondFactorOwedNotice, secondFactorOwedBy } from '@/components/account/SecondFactorOwed';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';

/** The path the export lives at; a person-scoped account route. */
export const ACCOUNT_EXPORT_PATH = '/api/account/export';
const FALLBACK_FILENAME = 'agrent-my-data.json';

type Outcome =
    | { kind: 'done' }
    | { kind: 'failed' }
    | { kind: 'signedOut' }
    /** A farm's code is owed first (`MFA_REQUIRED`). */
    | { kind: 'secondFactor'; farm: string | null }
    | { kind: 'rateLimited'; minutes: number };

function minutesFrom(retryAfter: string | null): number {
    const seconds = Number(retryAfter);
    // An unreadable header still says something true: "later", here an hour.
    if (!Number.isFinite(seconds) || seconds <= 0) return 60;
    return Math.max(1, Math.ceil(seconds / 60));
}

export function DataExportSection() {
    const t = useTranslations('account.security.dataExport');
    const notice = useTranslations('privacy');
    const [busy, setBusy] = useState(false);
    const [outcome, setOutcome] = useState<Outcome | null>(null);

    const download = async () => {
        if (busy) return;
        setBusy(true);
        setOutcome(null);
        try {
            const res = await fetch(ACCOUNT_EXPORT_PATH, { credentials: 'same-origin', cache: 'no-store' });
            if (res.status === 401) {
                setOutcome({ kind: 'signedOut' });
                return;
            }
            if (res.status === 429) {
                setOutcome({ kind: 'rateLimited', minutes: minutesFrom(res.headers.get('Retry-After')) });
                return;
            }
            const owedBy = await secondFactorOwedBy(res);
            if (owedBy !== undefined) {
                setOutcome({ kind: 'secondFactor', farm: owedBy });
                return;
            }
            if (!res.ok) {
                setOutcome({ kind: 'failed' });
                return;
            }
            const blob = await res.blob();
            const name = parseContentDispositionFilename(res.headers.get('Content-Disposition')) ?? FALLBACK_FILENAME;
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            setOutcome({ kind: 'done' });
        } catch {
            setOutcome({ kind: 'failed' });
        } finally {
            setBusy(false);
        }
    };

    return (
        <section className="space-y-default" aria-labelledby="account-data-export" id="download-data">
            <Heading level={3} id="account-data-export">
                {notice('exportTitle')}
            </Heading>
            <p className="text-xs text-content-muted">{notice('exportBody')}</p>
            <div>
                <Button variant="secondary" onClick={download} disabled={busy} id="download-account-data">
                    {busy ? t('busy') : t('action')}
                </Button>
            </div>
            {outcome?.kind === 'secondFactor' ? <SecondFactorOwedNotice farm={outcome.farm} anchor="#download-data" /> : null}
            {outcome && outcome.kind !== 'secondFactor' ? (
                <p
                    role="status"
                    aria-live="polite"
                    className={outcome.kind === 'done' ? 'text-xs text-content-muted' : 'text-xs text-content-error'}
                >
                    {outcome.kind === 'done' ? t('done') : null}
                    {outcome.kind === 'failed' ? t('failed') : null}
                    {outcome.kind === 'rateLimited' ? t('rateLimited', { minutes: outcome.minutes }) : null}
                    {outcome.kind === 'signedOut' ? (
                        <>
                            {t('signedOut')}{' '}
                            <a className="underline" href={SIGN_IN_AGAIN_HREF}>
                                {t('signInAgain')}
                            </a>
                        </>
                    ) : null}
                </p>
            ) : null}
        </section>
    );
}
