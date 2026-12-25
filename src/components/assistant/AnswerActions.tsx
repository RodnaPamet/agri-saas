'use client';

/**
 * What an answer lets a person do (#3903): open a page it speaks of, or
 * download a diary. All of it waits for a press. The one page that opens by
 * itself is opened by the panel, and stays here as a button too.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { useDownloadFanfare } from '@/components/ui/hooks';
import { ArrowRight, Download } from '@/components/ui/icons/nucleo';
import { InlineNotice } from '@/components/ui/inline-notice';
import { parseApiError } from '@/lib/api-client';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';

import { SignedOutNotice } from './SignedOutNotice';
import { pagesOf, type OpenablePage } from './open-target';
import type { AssistantTurn } from './store';
import type { AssistantDocument } from './stream-client';

/** A name can be longer than the panel is wide, and it must be read whole. */
const WHOLE_NAME = {
    className: 'h-auto min-h-7 max-w-full py-1',
    textWrapperClassName: 'whitespace-normal text-clip break-words text-left',
};

export interface AnswerActionsProps {
    answer: AssistantTurn['answer'];
    tenantSlug: string;
    /** The button comes too: after a question the focus goes back to it. */
    onOpen: (page: OpenablePage, button: HTMLElement) => void;
}

export function AnswerActions({ answer, tenantSlug, onOpen }: AnswerActionsProps) {
    const pages = pagesOf(answer, tenantSlug);
    if (pages.length === 0 && !answer.document) return null;
    return (
        <div className="flex flex-col items-start gap-tight">
            {pages.map((page) => (
                <Button
                    key={page.href}
                    variant="secondary"
                    icon={<ArrowRight />}
                    {...WHOLE_NAME}
                    onClick={(event) => onOpen(page, event.currentTarget)}
                >
                    {page.label}
                </Button>
            ))}
            {answer.document && <DocumentButton document={answer.document} tenantSlug={tenantSlug} />}
        </div>
    );
}

/** The document's own route, the one its screen in the app uses. */
function requestDocument(wanted: AssistantDocument, tenantSlug: string): Promise<Response> {
    const farm = `/api/t/${encodeURIComponent(tenantSlug)}`;
    switch (wanted.kind) {
        case 'farm-campaign':
            return fetch(`${farm}/reports/campaign-diary?campaign=${encodeURIComponent(wanted.campaign)}`, {
                method: 'POST',
            });
        case 'block-register':
            return fetch(`${farm}/locations/${encodeURIComponent(wanted.locationId)}/farm-record`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ from: wanted.from, to: wanted.to }),
            });
        case 'treatment':
            return fetch(`${farm}/journal/treatments/${encodeURIComponent(wanted.treatmentGroupId)}/farm-record`);
    }
}

type Outcome = 'signed-out' | { readonly variant: 'info' | 'error'; readonly text: string };

function DocumentButton({ document: wanted, tenantSlug }: { document: AssistantDocument; tenantSlug: string }) {
    const t = useTranslations('assistant');
    const tJournal = useTranslations('journal');
    const tErrors = useTranslations('errors');
    const fanfare = useDownloadFanfare();
    const [busy, setBusy] = useState(false);
    const [outcome, setOutcome] = useState<Outcome | null>(null);

    const refused = async (res: Response): Promise<Outcome> => {
        const { code, message } = await parseApiError(res);
        if (res.status === 401) return 'signed-out';
        return {
            // An empty period is an answer, not a fault.
            variant: code === 'REGISTER_EMPTY_FOR_PERIOD' ? 'info' : 'error',
            // The server translates every code that has a text, and no other.
            text: message && tErrors.has(code) ? message : tJournal('treatmentPdfFail'),
        };
    };

    const download = async (): Promise<void> => {
        setBusy(true);
        setOutcome(null);
        try {
            const res = await requestDocument(wanted, tenantSlug);
            if (!res.ok) {
                setOutcome(await refused(res));
                return;
            }
            const url = URL.createObjectURL(await res.blob());
            const a = document.createElement('a');
            a.href = url;
            a.download = parseContentDispositionFilename(res.headers.get('Content-Disposition')) ?? 'dnevnik.pdf';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            fanfare();
        } catch {
            setOutcome({ variant: 'error', text: t('documentOffline') });
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <Button
                variant="secondary"
                icon={<Download />}
                loading={busy}
                {...WHOLE_NAME}
                onClick={() => void download()}
            >
                {wanted.label}
            </Button>
            <p role="status" className="text-xs text-content-muted">
                {busy && t('documentWorking')}
            </p>
            {outcome === 'signed-out' ? (
                <SignedOutNotice />
            ) : (
                outcome && <InlineNotice variant={outcome.variant}>{outcome.text}</InlineNotice>
            )}
        </>
    );
}
