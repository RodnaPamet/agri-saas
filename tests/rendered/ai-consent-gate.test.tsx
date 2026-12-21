/**
 * The one-time AI consent screen (owner ruling 2026-12-21; App Store
 * 5.1.2(i)) and the account-settings withdrawal.
 *
 * What a careless change breaks: «Не сега» recording an answer anyway, Agree
 * posting without the version it showed, a person who already agreed being
 * asked again, and a withdrawal that leaves the in-page memo saying "agreed".
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { useState } from 'react';

const apiGet = jest.fn();
const apiPost = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
}));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/account/profile',
    useSearchParams: () => new URLSearchParams(),
}));

import { AI_CONSENT_URL, forgetAiConsentThisPage, useAiConsentGate } from '@/components/ai/ai-consent';
import { AiConsentCard } from '@/app/account/profile/AiConsentCard';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const REQUIRED = { consentedAt: null, version: null, currentVersion: 'v-test', provider: 'Anthropic', required: true };
const GIVEN = { ...REQUIRED, consentedAt: '2026-12-21T10:00:00.000Z', version: 'v-test', required: false };

function Harness({ onResult }: { onResult: (agreed: boolean) => void }) {
    const { ensure, dialog } = useAiConsentGate();
    const [busy, setBusy] = useState(false);
    return (
        <>
            <button
                type="button"
                id="harness-use-ai"
                disabled={busy}
                onClick={async () => {
                    setBusy(true);
                    onResult(await ensure());
                    setBusy(false);
                }}
            >
                use AI
            </button>
            {dialog}
        </>
    );
}

const wrap = (ui: React.ReactElement) =>
    render(
        <NextIntlClientProvider locale="en" messages={messages}>
            {ui}
        </NextIntlClientProvider>,
    );

beforeEach(() => {
    forgetAiConsentThisPage();
    apiGet.mockReset();
    apiPost.mockReset();
    apiDelete.mockReset();
});

// The consent screen is a <Modal>, which is a drawer on a phone and a dialog
// on a desktop — so every case runs on both.
describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    it('asks once: Agree posts the version the screen showed and lets the feature run', async () => {
        apiGet.mockResolvedValue(REQUIRED);
        apiPost.mockResolvedValue(GIVEN);
        const onResult = jest.fn();
        wrap(<Harness onResult={onResult} />);

        fireEvent.click(screen.getByText('use AI'));
        const agree = await screen.findByText(messages.aiConsent.dialog.agree);
        // The screen names the provider.
        expect(document.body.textContent).toContain('Anthropic');
        fireEvent.click(agree);

        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
        expect(apiPost).toHaveBeenCalledWith(AI_CONSENT_URL, { agree: true, version: 'v-test' });

        // Asked ONCE: a second use on the same page neither re-fetches nor re-asks.
        apiGet.mockClear();
        fireEvent.click(screen.getByText('use AI'));
        await waitFor(() => expect(onResult).toHaveBeenCalledTimes(2));
        expect(onResult).toHaveBeenLastCalledWith(true);
        expect(apiGet).not.toHaveBeenCalled();
    });

    it('«Not now» records nothing and keeps the feature from running', async () => {
        apiGet.mockResolvedValue(REQUIRED);
        const onResult = jest.fn();
        wrap(<Harness onResult={onResult} />);

        fireEvent.click(screen.getByText('use AI'));
        fireEvent.click(await screen.findByText(messages.aiConsent.dialog.notNow));

        await waitFor(() => expect(onResult).toHaveBeenCalledWith(false));
        expect(apiPost).not.toHaveBeenCalled();
    });

    it('does not show the screen to a person who already agreed', async () => {
        apiGet.mockResolvedValue(GIVEN);
        const onResult = jest.fn();
        wrap(<Harness onResult={onResult} />);

        fireEvent.click(screen.getByText('use AI'));
        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
        expect(screen.queryByText(messages.aiConsent.dialog.agree)).toBeNull();
    });

    it('settings: withdrawing calls DELETE and the next AI use asks again', async () => {
        // Prime the in-page memo with an agreement, as an earlier feature would.
        apiGet.mockResolvedValue(GIVEN);
        const onResult = jest.fn();
        wrap(
            <>
                <AiConsentCard initialConsentedAt="2026-12-21T10:00:00.000Z" provider="Anthropic" />
                <Harness onResult={onResult} />
            </>,
        );
        fireEvent.click(screen.getByText('use AI'));
        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));

        apiDelete.mockResolvedValue(REQUIRED);
        await act(async () => {
            fireEvent.click(screen.getByText(messages.aiConsent.settings.withdraw));
        });
        await waitFor(() => expect(apiDelete).toHaveBeenCalledWith(AI_CONSENT_URL));
        expect(await screen.findByText(messages.aiConsent.settings.agree)).toBeTruthy();

        apiGet.mockResolvedValue(REQUIRED);
        fireEvent.click(screen.getByText('use AI'));
        expect(await screen.findByText(messages.aiConsent.dialog.agree)).toBeTruthy();
    });
});
