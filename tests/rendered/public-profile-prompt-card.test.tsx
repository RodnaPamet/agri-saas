/**
 * The dashboard's «Публикувайте стопанството си» card — #2782.
 *
 * WHETHER it renders is the server's decision (`shouldPromptPublicProfile`,
 * covered by its own suite), so this asserts what the card does once mounted:
 * counts one `profile_prompt_shown`, sends the owner to the editor rather than
 * publishing anything itself, and records «Не сега» server-side — never in
 * localStorage, because the decision is the farm's, not the device's.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';

jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (path: string) => `/api/t/acme${path.startsWith('/') ? path : `/${path}`}`;
    const href = (path: string) => `/t/acme${path}`;
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => href,
        useTenantContext: () => ({ tenantSlug: 'acme' }),
    };
});
jest.mock('next-intl', () => {
    const t = (key: string) => key;
    return { useLocale: () => 'bg', useTranslations: () => t };
});
const recordUsageEvent = jest.fn();
jest.mock('@/lib/telemetry/usage-client', () => ({
    recordUsageEvent: (...a: unknown[]) => recordUsageEvent(...a),
}));

import { PublicProfilePromptCard } from '@/app/t/[tenantSlug]/(app)/dashboard/PublicProfilePromptCard';
import { restoreViewport, setViewport } from './viewport';

beforeEach(() => {
    recordUsageEvent.mockReset();
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })) as unknown as typeof fetch;
});
afterEach(restoreViewport);

describe.each(['mobile', 'desktop'] as const)('PublicProfilePromptCard at %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('counts one prompt and offers the editor, saying members-only is the default', () => {
        render(<PublicProfilePromptCard />);
        expect(screen.getByText('title')).toBeInTheDocument();
        expect(screen.getByText('membersOnly')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'open' })).toHaveAttribute(
            'href',
            '/t/acme/admin/public-profile',
        );
        expect(recordUsageEvent).toHaveBeenCalledTimes(1);
        expect(recordUsageEvent).toHaveBeenCalledWith('acme', 'profile_prompt_shown');
    });

    it('«Не сега» hides the card and records the decline on the server', async () => {
        const setItem = jest.spyOn(Storage.prototype, 'setItem');
        render(<PublicProfilePromptCard />);
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'notNow' }));
        });
        expect(screen.queryByText('title')).not.toBeInTheDocument();
        expect(global.fetch).toHaveBeenCalledWith('/api/t/acme/farm-brand/prompt', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dismissed: true }),
        });
        // Per FARM, server-side: nothing about the decision lands on the device.
        expect(setItem).not.toHaveBeenCalled();
        setItem.mockRestore();
    });
});
