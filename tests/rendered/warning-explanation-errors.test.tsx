/**
 * «Обясни» on the page (#3787 screening): a failure the client produced is
 * said in the reader's language, the call waits as long as the server's chain
 * can take, and a double tap sends one request.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import messages from '../../messages/bg/app.json';
import { API_OFFLINE_CODE, API_TIMEOUT_CODE, ApiClientError } from '@/lib/api-client';
import { WARNING_EXPLANATION_CLIENT_TIMEOUT_MS } from '@/lib/ai/warning-explanation-timing';
import { mobileOnly } from './viewport';

mobileOnly('a hook with a button and a paragraph; no viewport-switching primitive is rendered');

// The project-wide next-intl mock renders ENGLISH. This suite is about what a
// Bulgarian reader sees, so it reads the Bulgarian catalogue itself.
jest.mock('next-intl', () => {
    const bgMessages = (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('bg');
    const get = (path: string): unknown =>
        path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), bgMessages);
    return {
        useTranslations: (ns: string) => (key: string, values: Record<string, unknown> = {}) =>
            String(get(`${ns}.${key}`) ?? key).replace(/\{(\w+)\}/g, (_m, v: string) => String(values[v] ?? '')),
    };
});

const apiPost = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiPost: (...a: unknown[]) => apiPost(...a),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    usePermissions: () => ({ knowledge: { view: true } }),
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
}));
let release: (ok: boolean) => void = () => undefined;
const ensure = jest.fn(() => new Promise<boolean>((resolve) => (release = resolve)));
jest.mock('@/components/ai/ai-consent', () => ({
    useAiConsentGate: () => ({ ensure, dialog: null }),
}));

import { useWarningExplanation } from '@/app/t/[tenantSlug]/(app)/locations/[locationId]/useWarningExplanation';

function Harness() {
    const { button, result } = useWarningExplanation('loc1');
    return (
        <>
            {button('SPRAY_WINDOW', 'Неподходящ ден')}
            {result({ SPRAY_WINDOW: 'Неподходящ ден' })}
        </>
    );
}
const smart = messages.locations.smart;
const show = () => render(<Harness />);
const press = async () => {
    await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: smart.explainLabel.replace('{warning}', 'Неподходящ ден') }));
    });
};

beforeEach(() => {
    apiPost.mockReset();
    ensure.mockClear();
});

it.each([
    ['offline', new ApiClientError('No connection — this did not reach the server.', API_OFFLINE_CODE, 0), smart.explainOffline],
    ['a timeout', new ApiClientError('The server took too long to respond.', API_TIMEOUT_CODE, 0), smart.explainTimeout],
    ['a rate limit', new ApiClientError('Too many requests', 'RATE_LIMITED', 429), smart.explainRateLimited],
    ['a proxy\'s bare 502', new ApiClientError('Request failed with status 502', 'UNKNOWN', 502), smart.explainFailed],
])('%s is said in Bulgarian from the catalogue, not in the client\'s English', async (_l, err, text) => {
    apiPost.mockRejectedValue(err);
    show();
    await press();
    await act(async () => release(true));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText(err.message)).toBeNull();
});

it('a server refusal keeps the server\'s own (translated) words', async () => {
    apiPost.mockRejectedValue(new ApiClientError('Обяснението не можа да бъде написано.', 'WARNING_EXPLANATION_UNAVAILABLE', 503));
    show();
    await press();
    await act(async () => release(true));
    expect(await screen.findByText('Обяснението не можа да бъде написано.')).toBeTruthy();
});

it('waits as long as the server can take, not the default 20 s', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    apiPost.mockResolvedValue({ kind: 'SPRAY_WINDOW', explanation: 'Вятърът е силен.', factors: [], confidence: 'high' });
    show();
    await press();
    await act(async () => release(true));
    expect(timeout).toHaveBeenCalledWith(WARNING_EXPLANATION_CLIENT_TIMEOUT_MS);
    expect(apiPost.mock.calls[0][3]).toEqual({ signal: expect.any(Object) });
    timeout.mockRestore();
});

it('a double tap while the consent check is open sends one request', async () => {
    apiPost.mockResolvedValue({ kind: 'SPRAY_WINDOW', explanation: 'Вятърът е силен.', factors: [], confidence: 'high' });
    show();
    // Both taps land before React re-renders, so the disabled state cannot stop the second.
    const button = screen.getByRole('button', { name: smart.explainLabel.replace('{warning}', 'Неподходящ ден') });
    await act(async () => {
        button.click();
        button.click();
    });
    await act(async () => release(true));
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledTimes(1);
});
