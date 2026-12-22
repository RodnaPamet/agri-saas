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
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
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
import { AI_CONSENT_TEXT_VERSION, useAiConsentGate } from '@/components/ai/ai-consent';
import { ApiClientError } from '@/lib/api-client';
import messages from '../../messages/en/app.json';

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
