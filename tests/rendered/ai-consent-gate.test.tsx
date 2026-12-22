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

import {
    AI_CONSENT_TEXT_VERSION,
    AI_CONSENT_URL,
    AI_EXTRA_DATA_URL,
    forgetAiConsentThisPage,
    useAiConsentGate,
} from '@/components/ai/ai-consent';
import { AiConsentCard } from '@/app/account/profile/AiConsentCard';
import { ApiClientError } from '@/lib/api-client';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

/** The words this bundle carries — so the screen is not stale. */
const V = AI_CONSENT_TEXT_VERSION;
const NO_EXTRA = { enabled: false, consentedAt: null, version: null };
const REQUIRED = {
    consentedAt: null,
    version: null,
    currentVersion: V,
    provider: 'Anthropic',
    required: true,
    extraData: NO_EXTRA,
};
const GIVEN = { ...REQUIRED, consentedAt: '2026-12-21T10:00:00.000Z', version: V, required: false };
const D = messages.aiConsent.dialog;
const S = messages.aiConsent.settings;
const aiSwitch = () => screen.getByRole('switch', { name: D.aiSwitch });
const extraSwitch = () => screen.getByRole('switch', { name: D.extraSwitch });
const saveButton = () => screen.getByText(D.save).closest('button') as HTMLButtonElement;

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

    it('asks once: both switches start OFF, Save needs «AI features», and posts the version shown', async () => {
        apiGet.mockResolvedValue(REQUIRED);
        apiPost.mockResolvedValue(GIVEN);
        const onResult = jest.fn();
        wrap(<Harness onResult={onResult} />);

        fireEvent.click(screen.getByText('use AI'));
        await screen.findByText(D.save);
        // The screen names the provider and what each feature sends.
        expect(document.body.textContent).toContain('Anthropic');
        expect(document.body.textContent).toContain(D.sentWarning);
        // Never pre-ticked, and the second cannot be on without the first.
        expect(aiSwitch().getAttribute('aria-checked')).toBe('false');
        expect(extraSwitch().getAttribute('aria-checked')).toBe('false');
        expect(extraSwitch()).toBeDisabled();
        expect(saveButton()).toBeDisabled();

        fireEvent.click(aiSwitch());
        expect(saveButton()).not.toBeDisabled();
        fireEvent.click(saveButton());

        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
        expect(apiPost).toHaveBeenCalledWith(AI_CONSENT_URL, {
            agree: true,
            version: V,
            extraData: false,
        });

        // Asked ONCE: a second use on the same page neither re-fetches nor re-asks.
        apiGet.mockClear();
        fireEvent.click(screen.getByText('use AI'));
        await waitFor(() => expect(onResult).toHaveBeenCalledTimes(2));
        expect(onResult).toHaveBeenLastCalledWith(true);
        expect(apiGet).not.toHaveBeenCalled();
    });

    it('the second switch is sent when turned on, and goes off with the first', async () => {
        apiGet.mockResolvedValue(REQUIRED);
        apiPost.mockResolvedValue(GIVEN);
        const onResult = jest.fn();
        wrap(<Harness onResult={onResult} />);

        fireEvent.click(screen.getByText('use AI'));
        await screen.findByText(D.save);
        fireEvent.click(aiSwitch());
        fireEvent.click(extraSwitch());
        expect(extraSwitch().getAttribute('aria-checked')).toBe('true');
        // Turning the first off turns the second off too.
        fireEvent.click(aiSwitch());
        expect(extraSwitch().getAttribute('aria-checked')).toBe('false');
        fireEvent.click(aiSwitch());
        fireEvent.click(extraSwitch());
        fireEvent.click(saveButton());

        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
        expect(apiPost).toHaveBeenCalledWith(AI_CONSENT_URL, {
            agree: true,
            version: V,
            extraData: true,
        });
    });

    it('«Not now» records nothing and keeps the feature from running', async () => {
        apiGet.mockResolvedValue(REQUIRED);
        const onResult = jest.fn();
        wrap(<Harness onResult={onResult} />);

        fireEvent.click(screen.getByText('use AI'));
        fireEvent.click(await screen.findByText(D.notNow));

        await waitFor(() => expect(onResult).toHaveBeenCalledWith(false));
        expect(apiPost).not.toHaveBeenCalled();
    });

    it('does not show the screen to a person who already agreed', async () => {
        apiGet.mockResolvedValue(GIVEN);
        const onResult = jest.fn();
        wrap(<Harness onResult={onResult} />);

        fireEvent.click(screen.getByText('use AI'));
        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
        expect(screen.queryByText(D.save)).toBeNull();
    });

    it('settings: each switch changes on its own, and switching AI off asks again next time', async () => {
        // Prime the in-page memo with an agreement, as an earlier feature would.
        apiGet.mockResolvedValue(GIVEN);
        const onResult = jest.fn();
        wrap(
            <>
                <AiConsentCard
                    initialConsentedAt="2026-12-21T10:00:00.000Z"
                    initialExtraConsentedAt={null}
                    provider="Anthropic"
                    currentVersion={V}
                />
                <Harness onResult={onResult} />
            </>,
        );
        fireEvent.click(screen.getByText('use AI'));
        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));

        // The second switch, on its own.
        expect(await screen.findByText(S.extraOff)).toBeTruthy();
        apiPost.mockResolvedValue({
            ...GIVEN,
            extraData: { enabled: true, consentedAt: '2026-12-22T09:00:00.000Z', version: V },
        });
        await act(async () => {
            fireEvent.click(extraSwitch());
        });
        expect(apiPost).toHaveBeenCalledWith(AI_EXTRA_DATA_URL, { agree: true, version: V });
        await waitFor(() => expect(extraSwitch().getAttribute('aria-checked')).toBe('true'));

        apiDelete.mockResolvedValue(undefined);
        await act(async () => {
            fireEvent.click(extraSwitch());
        });
        expect(apiDelete).toHaveBeenCalledWith(AI_EXTRA_DATA_URL);
        expect(await screen.findByText(S.extraOff)).toBeTruthy();

        // The first switch off withdraws both, and disables the second.
        await act(async () => {
            fireEvent.click(aiSwitch());
        });
        await waitFor(() => expect(apiDelete).toHaveBeenCalledWith(AI_CONSENT_URL));
        expect(await screen.findByText(S.extraNeedsAi)).toBeTruthy();
        expect(extraSwitch()).toBeDisabled();

        apiGet.mockResolvedValue(REQUIRED);
        fireEvent.click(screen.getByText('use AI'));
        expect(await screen.findByText(D.save)).toBeTruthy();
    });

    /*
     * A page left open across a deploy shows OLDER words. It must ask for a
     * reload, never record agreement to the new version over the old text.
     */
    it('the server asks about newer words: reload, and nothing is sent', async () => {
        apiGet.mockResolvedValue({ ...REQUIRED, currentVersion: '2099-01-01' });
        wrap(<Harness onResult={jest.fn()} />);
        fireEvent.click(screen.getByText('use AI'));
        expect(await screen.findByText(D.reload)).toBeTruthy();
        fireEvent.click(aiSwitch());
        expect(saveButton()).toBeDisabled();
        fireEvent.click(saveButton());
        expect(apiPost).not.toHaveBeenCalled();
    });

    it('a version refusal on save becomes the reload message, not «try again»', async () => {
        apiGet.mockResolvedValue(REQUIRED);
        apiPost.mockRejectedValue(
            new ApiClientError('The consent text shown is not the current one.', 'AI_CONSENT_VERSION_MISMATCH', 400),
        );
        wrap(<Harness onResult={jest.fn()} />);
        fireEvent.click(screen.getByText('use AI'));
        await screen.findByText(D.save);
        fireEvent.click(aiSwitch());
        await act(async () => {
            fireEvent.click(saveButton());
        });
        expect(await screen.findByText(D.reload)).toBeTruthy();
        expect(screen.queryByText(D.failed)).toBeNull();
        expect(saveButton()).toBeDisabled();
    });

    it('each switch is described by the sentence that says what it sends, with a 44px target and a label that toggles it', async () => {
        apiGet.mockResolvedValue(REQUIRED);
        wrap(<Harness onResult={jest.fn()} />);
        fireEvent.click(screen.getByText('use AI'));
        await screen.findByText(D.save);
        for (const sw of [aiSwitch(), extraSwitch()]) {
            const ids = (sw.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
            expect(ids.length).toBeGreaterThan(0);
            for (const id of ids) expect(document.getElementById(id)?.textContent?.length).toBeGreaterThan(10);
            expect(sw.className).toContain('after:-inset-3.5');
        }
        // A tap on the words toggles the switch: each label is FOR its control.
        expect(aiSwitch().getAttribute('aria-checked')).toBe('false');
        fireEvent.click(screen.getByText(D.aiSwitch, { selector: 'label' }));
        expect(aiSwitch().getAttribute('aria-checked')).toBe('true');
        fireEvent.click(screen.getByText(D.extraSwitch, { selector: 'label' }));
        expect(extraSwitch().getAttribute('aria-checked')).toBe('true');
        expect(document.getElementById(extraSwitch().getAttribute('aria-describedby')!)?.textContent)
            .toContain(D.extraBody.replaceAll('{provider}', 'Anthropic'));
    });
});
