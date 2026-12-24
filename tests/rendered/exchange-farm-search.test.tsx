/**
 * Rendered: the farms Борса's search finds (#3861).
 */
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { FarmSearchResults } from '@/app/t/[tenantSlug]/(app)/exchange/FarmSearchResults';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';
import { boardFarmSearch, FARM_SEARCH_LIMIT, type FarmHit } from '@/lib/exchange/farm-search';

const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => {
    const actual = jest.requireActual('@/lib/api-client');
    return { ...actual, apiGet: (url: string) => apiGet(url) };
});

const farm = (n: number, over: Partial<FarmHit> = {}): FarmHit => ({
    handle: `farm-${n}`, displayName: `Стопанство ${n}`, tagline: null, oblast: null, crops: [], ...over,
});

function mount(text = 'Стопанство', publishHref: string | null = null, regionCodes: string[] = []) {
    const search = boardFarmSearch({ text, regionCodes, commodities: [] });
    if (!search) throw new Error('nothing to search');
    return render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
            <TooltipProvider>
                <FarmSearchResults search={search} publishHref={publishHref} />
            </TooltipProvider>
        </SWRConfig>,
    );
}

beforeEach(() => apiGet.mockReset());

it('each farm opens its public page, with what it published about itself', async () => {
    apiGet.mockResolvedValue([
        farm(1, { tagline: 'Зърно от Плевен', oblast: 'Плевен', crops: ['Пшеница', 'Овес'] }),
    ]);
    mount();
    const link = await screen.findByRole('link', { name: /Стопанство 1/ });
    expect(link).toHaveAttribute('href', '/f/farm-1');
    expect(link).toHaveTextContent('Зърно от Плевен');
    expect(link).toHaveTextContent('Плевен · Пшеница, Овес');
    expect(apiGet).toHaveBeenCalledTimes(1);
});

it('while it loads it says so, and does not say that nothing was found', () => {
    apiGet.mockReturnValue(new Promise(() => {}));
    mount();
    expect(screen.getByText('Searching for farms…')).toBeInTheDocument();
    expect(screen.queryByText(/No farms found/)).toBeNull();
});

it('nothing found: says when a farm appears here, and links the publishing screen', async () => {
    apiGet.mockResolvedValue([]);
    mount('Победа', '/t/acme/admin/public-profile');
    expect(await screen.findByText(/A farm appears here once it publishes its page/)).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute('href', '/t/acme/admin/public-profile');
});

it('nothing found, for somebody who may not publish: no link', async () => {
    apiGet.mockResolvedValue([]);
    mount('Победа', null);
    expect(await screen.findByText(/No farms found/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
});

it('a refused read is an error with a retry, never "nothing found", and is not retried by itself', async () => {
    apiGet.mockRejectedValueOnce(new ApiClientError('Too many', 'RATE_LIMITED', 429));
    mount();
    expect(await screen.findByRole('alert')).toHaveTextContent('The farms could not be loaded.');
    expect(screen.queryByText(/No farms found/)).toBeNull();
    expect(apiGet).toHaveBeenCalledTimes(1);

    apiGet.mockResolvedValue([farm(2)]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: /Стопанство 2/ })).toBeInTheDocument();
});

it('many farms start short, and a full answer says there may be more', async () => {
    apiGet.mockResolvedValue(Array.from({ length: FARM_SEARCH_LIMIT }, (_, i) => farm(i)));
    mount();
    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(5));
    expect(screen.getByText(/There may be more farms/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: `Show all (${FARM_SEARCH_LIMIT})` }));
    expect(screen.getAllByRole('link')).toHaveLength(FARM_SEARCH_LIMIT);
});

it('several chosen oblasti are narrowed on this side', async () => {
    apiGet.mockResolvedValue([farm(1, { oblast: 'Плевен' }), farm(2, { oblast: 'Русе' })]);
    mount('', null, ['BG-15', 'BG-03']);
    expect(await screen.findByRole('link', { name: /Стопанство 1/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Стопанство 2/ })).toBeNull();
});
