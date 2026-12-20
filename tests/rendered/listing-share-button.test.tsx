/**
 * «Сподели обявата» — #2772.
 *
 * The share target is ASKED for when the panel opens, so the cases that
 * matter are the server's answers: a url (the seller's public page), no url
 * (a text-only share), PAST_DUE (refused, and said so) and not-found (the
 * listing closed since the screen loaded). Both viewports, because the button
 * sits in the listing Sheet on a phone and beside the map on a desktop.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';

jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (path: string) => `/api/t/acme${path.startsWith('/') ? path : `/${path}`}`;
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantContext: () => ({ tenantSlug: 'acme' }),
    };
});

jest.mock('next-intl', () => {
    const t = (key: string) => key;
    t.has = () => true;
    t.rich = (k: string) => k;
    t.markup = (k: string) => k;
    t.raw = (k: string) => k;
    return { useLocale: () => 'bg', useTranslations: () => t };
});

const recordUsageEvent = jest.fn();
jest.mock('@/lib/telemetry/usage-client', () => ({
    recordUsageEvent: (...a: unknown[]) => recordUsageEvent(...a),
}));

import { ListingShareButton } from '@/components/exchange/ListingShareButton';
import { restoreViewport, setViewport } from './viewport';

function respond(status: number, body: unknown) {
    global.fetch = jest.fn(async () => ({
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => body,
        text: async () => JSON.stringify(body),
    })) as unknown as typeof fetch;
}

async function open() {
    await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'shareListing' }));
    });
}

afterEach(() => {
    restoreViewport();
    recordUsageEvent.mockReset();
});

describe.each(['mobile', 'desktop'] as const)('ListingShareButton at %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('asks the server, then shares the message with the seller’s page last', async () => {
        respond(200, {
            listingId: 'l1',
            farm: { handle: 'pobeda', displayName: 'Победа' },
            url: 'https://app.agrent.bg/f/pobeda',
        });
        render(<ListingShareButton listingId="l1" message="Продава: пшеница, 50 т" />);
        await open();

        expect(global.fetch).toHaveBeenCalledWith(
            '/api/t/acme/exchange/listings/l1/share',
            expect.anything(),
        );
        const viber = await screen.findByRole('link', { name: 'viber' });
        expect(decodeURIComponent(viber.getAttribute('href')!)).toBe(
            'viber://forward?text=Продава: пшеница, 50 т — https://app.agrent.bg/f/pobeda',
        );
        expect(screen.getByRole('img', { name: 'qrTitle' })).toBeInTheDocument();

        fireEvent.click(viber);
        expect(recordUsageEvent).toHaveBeenCalledWith('acme', 'listing_share_viber');
    });

    it('a seller with no public page shares text only — no QR', async () => {
        respond(200, { listingId: 'l1', farm: null, url: null });
        render(<ListingShareButton listingId="l1" message="Продава: пшеница, 50 т" />);
        await open();
        await screen.findByRole('link', { name: 'whatsapp' });
        expect(screen.queryByRole('img', { name: 'qrTitle' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'copyText' })).toBeInTheDocument();
    });

    it('a PAST_DUE farm is told why, and offered no channel', async () => {
        respond(403, { error: { code: 'PAST_DUE_RESTRICTED', message: 'x' } });
        render(<ListingShareButton listingId="l1" message="m" />);
        await open();
        expect(await screen.findByText('listingPastDue')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'viber' })).not.toBeInTheDocument();
    });

    it('a listing that closed since the screen loaded cannot be shared', async () => {
        respond(404, { error: { code: 'LISTING_NOT_FOUND', message: 'x' } });
        render(<ListingShareButton listingId="l1" message="m" />);
        await open();
        expect(await screen.findByText('listingUnavailable')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'viber' })).not.toBeInTheDocument();
    });
});
