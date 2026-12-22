/**
 * The briefing card's consent prompt RE-ASKS even when this page already
 * remembers an agreement.
 *
 * The server answering `AI_CONSENT_REQUIRED` is the authority: the person
 * withdrew on another page, or the wording changed. The page's in-memory
 * "agreed" would otherwise make «Включи» resolve at once, refetch, and get
 * the same refusal — a button that does nothing.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

const apiGet = jest.fn();
const apiPost = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: (...a: unknown[]) => apiPost(...a),
}));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/dashboard',
    useSearchParams: () => new URLSearchParams(),
}));
const mutate = jest.fn();
let swrError: unknown = null;
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: undefined, error: swrError, mutate }),
}));

import { FieldBriefingCard } from '@/app/t/[tenantSlug]/(app)/dashboard/FieldBriefingCard';
import {
    AI_CONSENT_TEXT_VERSION,
    AI_EXTRA_DATA_URL,
    forgetAiConsentThisPage,
    useAiConsentGate,
} from '@/components/ai/ai-consent';
import { ApiClientError } from '@/lib/api-client';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const REQUIRED = {
    consentedAt: null,
    version: null,
    currentVersion: AI_CONSENT_TEXT_VERSION,
    provider: 'Anthropic',
    required: true,
    extraData: { enabled: false, consentedAt: null, version: null },
};

/** An earlier feature on the same page, which leaves the memo set. */
function EarlierFeature() {
    const { ensure } = useAiConsentGate();
    return (
        <button type="button" onClick={() => void ensure()}>
            earlier
        </button>
    );
}

// The consent screen is a <Modal> — a drawer on a phone, a dialog on a desktop.
describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    beforeEach(() => {
        forgetAiConsentThisPage();
        apiGet.mockReset();
        apiPost.mockReset();
        mutate.mockReset();
    });

    it('«enable» on a server refusal asks again rather than trusting the page memo', async () => {
        swrError = new ApiClientError('Agree first.', 'AI_CONSENT_REQUIRED', 403);
        render(
            <NextIntlClientProvider locale="en" messages={messages}>
                <EarlierFeature />
                <FieldBriefingCard />
            </NextIntlClientProvider>,
        );
        // The memo: an earlier feature found the person had agreed.
        apiGet.mockResolvedValueOnce({ ...REQUIRED, required: false, consentedAt: '2026-12-22T08:00:00Z' });
        await act(async () => {
            fireEvent.click(screen.getByText('earlier'));
        });
        // Then the briefing is refused anyway, and the person presses «enable».
        apiGet.mockResolvedValueOnce(REQUIRED);
        await act(async () => {
            fireEvent.click(screen.getByText(messages.aiConsent.prompt.enable));
        });
        expect(apiGet).toHaveBeenCalledTimes(2);
        expect(await screen.findByText(messages.aiConsent.dialog.save)).toBeTruthy();
        expect(mutate).not.toHaveBeenCalled();
    });

    /*
     * AI features on, «Асистентът да вижда данните на стопанството» off: the
     * briefing is made from the farm's data (owner ruling 2026-12-22), so the card
     * invites the second switch — with that switch's own words — and turns it on
     * only when asked, sending the version of the words it showed.
     */
    it('the second switch is invited with its own words, and turned on only on «enable»', async () => {
        swrError = new ApiClientError('x', 'AI_EXTRA_DATA_CONSENT_REQUIRED', 403);
        apiGet.mockResolvedValue({ ...REQUIRED, required: false, consentedAt: '2026-12-22T08:00:00Z' });
        apiPost.mockResolvedValue({});
        render(
            <NextIntlClientProvider locale="en" messages={messages}>
                <FieldBriefingCard />
            </NextIntlClientProvider>,
        );
        expect(await screen.findByText(messages.aiConsent.prompt.briefingExtra)).toBeTruthy();
        expect(
            await screen.findByText(messages.aiConsent.dialog.extraBody.replaceAll('{provider}', 'Anthropic')),
        ).toBeTruthy();
        expect(apiPost).not.toHaveBeenCalled();
        await act(async () => {
            fireEvent.click(screen.getByText(messages.aiConsent.prompt.enable));
        });
        expect(apiPost).toHaveBeenCalledWith(AI_EXTRA_DATA_URL, { agree: true, version: AI_CONSENT_TEXT_VERSION });
        expect(mutate).toHaveBeenCalledTimes(1);
    });

    // A failed READ of the consent state is not «your answer was not saved»,
    // and the enable button cannot work without it: a neutral line and a retry.
    it('a failed load says so neutrally and offers a retry that reads again', async () => {
        swrError = new ApiClientError('x', 'AI_EXTRA_DATA_CONSENT_REQUIRED', 403);
        apiGet.mockRejectedValueOnce(new ApiClientError('down', 'UNKNOWN', 502));
        render(
            <NextIntlClientProvider locale="en" messages={messages}>
                <FieldBriefingCard />
            </NextIntlClientProvider>,
        );
        expect(await screen.findByText(messages.aiConsent.prompt.loadFailed)).toBeTruthy();
        expect(screen.queryByText(messages.aiConsent.dialog.failed)).toBeNull();
        expect(screen.queryByText(messages.aiConsent.prompt.enable)).toBeNull();
        apiGet.mockResolvedValueOnce({ ...REQUIRED, required: false, consentedAt: '2026-12-22T08:00:00Z' });
        await act(async () => {
            fireEvent.click(screen.getByText(messages.aiConsent.prompt.retry));
        });
        expect(apiGet).toHaveBeenCalledTimes(2);
        expect(await screen.findByText(messages.aiConsent.prompt.enable)).toBeTruthy();
        expect(screen.queryByText(messages.aiConsent.prompt.loadFailed)).toBeNull();
    });
});
