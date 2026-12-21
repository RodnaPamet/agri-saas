/**
 * «Публикувайте стопанството си» — the wizard's last step, #2782.
 *
 * Owner ruling 2026-12-20: every new farm is asked ONCE, skippably, and
 * members-only stays the default. So the properties are:
 *
 *   · the step appears only when the flag is on, and never publishes by
 *     itself — the consent box gates the button;
 *   · publishing runs the EDITOR's four operations in order, consent last
 *     but one, against the new farm's slug;
 *   · skipping records the decline SERVER-side, so the dashboard does not
 *     ask the same question a minute later;
 *   · both funnel counters fire.
 *
 * Both viewports, because the wizard is a phone-first single card.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('next-intl', () => ({
    useLocale: () => 'bg',
    useTranslations: () => {
        const t = (key: string) => key;
        (t as unknown as { rich: (k: string) => string }).rich = (k: string) => k;
        return t;
    },
}));
jest.mock('next-auth/react', () => ({
    signIn: jest.fn(async () => ({ error: undefined })),
    getCsrfToken: jest.fn(async () => 'csrf'),
}));
jest.mock('@/components/auth/TurnstileWidget', () => ({ TurnstileWidget: () => null }));

const recordUsageEvent = jest.fn();
jest.mock('@/lib/telemetry/usage-client', () => ({
    recordUsageEvent: (...a: unknown[]) => recordUsageEvent(...a),
    setUsageTelemetryEnabled: jest.fn(),
}));

import { FarmWizard } from '@/app/start/FarmWizard';
import { CONSENT_TEXT_VERSION } from '@/lib/public-profile/consent';
import { TERMS_VERSION } from '@/lib/legal/terms';
import { restoreViewport, setViewport } from './viewport';

const SLUG = 'pobeda-1a2b';
let calls: { url: string; method: string; body: unknown }[];

beforeEach(() => {
    calls = [];
    recordUsageEvent.mockReset();
    global.fetch = jest.fn(async (url: unknown, init?: { method?: string; body?: string }) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        calls.push({ url: u, method, body: init?.body ? JSON.parse(init.body) : undefined });
        if (u.includes('/api/me/farms')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ farm: { slug: SLUG }, identityVerification: 'not_requested' }),
            };
        }
        if (u.endsWith('/farm-brand/handle')) {
            return { ok: true, status: 200, json: async () => ({ handle: 'pobeda' }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
    }) as unknown as typeof fetch;
});
afterEach(restoreViewport);

async function createFarm(publicProfileEnabled: boolean) {
    render(
        <FarmWizard
            startAtFarmType
            termsVersion={TERMS_VERSION}
            publicProfileEnabled={publicProfileEnabled}
        />,
    );
    fireEvent.click(screen.getByText('typeIndividual'));
    fireEvent.change(screen.getByLabelText('farmNameLabel'), { target: { value: 'Победа' } });
    await act(async () => {
        fireEvent.click(screen.getByText('finish'));
    });
}

const tenantCalls = () => calls.filter((c) => c.url.startsWith(`/api/t/${SLUG}/`));

describe.each(['mobile', 'desktop'] as const)('the publish step at %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('is absent when the public-profile flag is off — straight to done', async () => {
        await createFarm(false);
        await waitFor(() => expect(screen.getByText('doneTitle')).toBeInTheDocument());
        expect(screen.queryByText('publishTitle')).not.toBeInTheDocument();
        expect(recordUsageEvent).not.toHaveBeenCalled();
    });

    it('shows what becomes public, and will not publish until consent is given', async () => {
        await createFarm(true);
        await screen.findByText('publishTitle');
        expect(recordUsageEvent).toHaveBeenCalledWith(SLUG, 'profile_prompt_shown');

        // The name and the address the server will store, and the editor's
        // consent text — what becomes visible, and to whom.
        const preview = document.getElementById('w-publish-preview')!;
        expect(preview.textContent).toContain('Победа');
        expect(preview.textContent).toContain('/f/pobeda');
        expect(screen.getByText('consentBody')).toBeInTheDocument();

        const publish = screen.getByRole('button', { name: 'publishSubmit' });
        expect(publish).toBeDisabled();
        expect(tenantCalls()).toEqual([]);
    });

    it('publishes through the editor’s four operations, in order', async () => {
        await createFarm(true);
        await screen.findByText('publishTitle');
        fireEvent.click(screen.getByRole('checkbox'));
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'publishSubmit' }));
        });
        await screen.findByText('doneTitle');

        expect(tenantCalls().map((c) => [c.method, c.url.replace(`/api/t/${SLUG}`, '')])).toEqual([
            ['PUT', '/farm-brand'],
            ['PUT', '/farm-brand/handle'],
            ['PUT', '/farm-brand/consent'],
            ['PUT', '/farm-brand/publication'],
        ]);
        expect(tenantCalls()[0].body).toEqual({ displayName: 'Победа' });
        expect(tenantCalls()[1].body).toEqual({ handle: 'pobeda' });
        expect(tenantCalls()[2].body).toEqual({ textVersion: CONSENT_TEXT_VERSION });
        expect(tenantCalls()[3].body).toEqual({ published: true });
        expect(recordUsageEvent).toHaveBeenCalledWith(SLUG, 'profile_published');
        expect(screen.getByText('donePublished')).toBeInTheDocument();
    });

    it('skipping records the decline on the server and publishes nothing', async () => {
        await createFarm(true);
        await screen.findByText('publishTitle');
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'publishSkip' }));
        });
        await screen.findByText('doneTitle');

        expect(tenantCalls()).toEqual([
            { url: `/api/t/${SLUG}/farm-brand/prompt`, method: 'PUT', body: { dismissed: true } },
        ]);
        expect(recordUsageEvent).not.toHaveBeenCalledWith(SLUG, 'profile_published');
    });
});
