/**
 * A shared photo on a new diary entry (#3684): the REAL share page, the REAL
 * treatment form and the REAL offline hook, over a double of the server.
 *
 * The diary is a compliance register. So what is pinned is that the share
 * records nothing by itself, that the photo goes only after the person's own
 * save and through the entry's existing upload route, and that a photo which
 * could not follow its entry is SAID to be missing.
 */
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const push = jest.fn();
const router = { push, replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() };
jest.mock('next/navigation', () => ({
    useRouter: () => router,
    usePathname: () => '/t/acme/share',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme Farms', tenantSlug: 'acme', currencySymbol: '€' }),
}));
jest.mock('@/lib/telemetry/usage-client', () => ({ recordUsageEvent: jest.fn() }));
jest.mock('@/components/ai/ai-consent', () => ({
    useAiConsentGate: () => ({ ensure: async () => true, dialog: null }),
}));
jest.mock('@/components/ui/map/MapCanvas', () => ({ MapCanvas: () => null }));
jest.mock('next/dynamic', () => () => () => null);
jest.mock('@/lib/pwa/share-stash', () => ({
    readShared: jest.fn(),
    discardShared: jest.fn().mockResolvedValue(undefined),
}));

const mockReads: Record<string, unknown> = {
    '/items': [{ id: 'item-1', name: 'Тест Препарат', category: 'PESTICIDE' }],
    '/units?measure=RATE': { units: [{ id: 'unit-1', key: 'l_per_ha', symbol: 'л/ха' }] },
    '/parcels/by-crop': { crops: [{ cropType: 'Пшеница', parcelCount: 1, areaHaTotal: 2 }] },
    [`/parcels/by-crop?crop=${encodeURIComponent('Пшеница')}`]: {
        parcels: [{ id: 'p-1', name: 'Парцел 1', areaHa: 2, locationId: 'b-1', locationName: 'Блок А', geometry: null }],
    },
};
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        if (key === null || key.startsWith('/journal/') || key.includes('/use-preview?')) return { data: undefined, isLoading: false, error: undefined };
        if (!(key in mockReads)) throw new Error(`no route serves ${key}`);
        return { data: mockReads[key], isLoading: false, error: undefined, mutate: jest.fn() };
    },
}));

import { ShareClient } from '@/app/t/[tenantSlug]/(app)/share/ShareClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { discardShared, readShared } from '@/lib/pwa/share-stash';

import { restoreViewport, setViewport } from './viewport';

const discard = discardShared as jest.Mock;
const PHOTO = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'leaf.jpg', { type: 'image/jpeg' });

/** What the server got, in order. */
let calls: { method: string; url: string; init?: RequestInit }[];
let uploadStatus: number[];
/** The day's rows, page by page: the entry asked for need not be on the first. */
let pages: { rows: unknown[]; nextCursor: string | null }[];
/** Held by a test that leaves while the entry is being looked up. */
let lookup: Promise<void>;
let treatment: () => Response | Promise<Response>;
const json = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;

beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    (readShared as jest.Mock).mockResolvedValue({ file: PHOTO, text: '', sharedAt: Date.now() });
    calls = [];
    uploadStatus = [];
    lookup = Promise.resolve();
    treatment = () => json({ treatmentGroupId: 'handle-1', parcelCount: 1, taskIds: ['t'], replayed: false }, 201);
    pages = [
        { rows: [{ id: 'someone-elses', treatment: { treatmentGroupId: 'handle-0' } }], nextCursor: 'more' },
        { rows: [{ id: 'entry-1', treatment: { treatmentGroupId: 'handle-1' } }], nextCursor: null },
    ];
    (global as { fetch?: unknown }).fetch = jest.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ method, url: String(url), init });
        if (method === 'POST' && url === '/api/t/acme/journal/treatments') return treatment();
        if (method === 'POST' && url === '/api/t/acme/journal/entry-1/files') {
            const status = uploadStatus.shift() ?? 201;
            return json(status < 400 ? { id: 'link' } : { error: { code: 'X', message: 'no' } }, status);
        }
        if (method === 'GET' && String(url).startsWith('/api/t/acme/journal?')) {
            await lookup;
            return json(pages[String(url).includes('cursor=more') ? 1 : 0]);
        }
        return json({}, 404);
    });
});
afterEach(() => {
    restoreViewport();
    (global as { fetch?: unknown }).fetch = undefined;
});

const u = () => userEvent.setup({ delay: null, pointerEventsCheck: 0 });
const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.url);

async function mountPage(diary = true) {
    render(
        <TooltipProvider>
            <ShareClient tenantSlug="acme" photoHint={null} diary={diary} channels={false} arrival={null} />
        </TooltipProvider>,
    );
    await screen.findByAltText('The shared photo');
}
async function pick(field: string, option: RegExp) {
    await u().click(screen.getByRole('combobox', { name: field }));
    const found = (await screen.findAllByRole('option')).find((o) => option.test(o.textContent ?? ''));
    await u().click(found as HTMLElement);
}
async function fillAndSave() {
    await u().click(screen.getByRole('button', { name: 'New diary entry' }));
    await pick('Crop', /Пшеница/);
    await pick('Product', /Тест Препарат/);
    fireEvent.change(screen.getByLabelText(/Application dose/), { target: { value: '2' } });
    await pick('Unit', /л\/ха/);
    await u().click(screen.getByRole('button', { name: 'Next' }));
    await u().click((await screen.findAllByRole('checkbox'))[0]);
    await u().click(screen.getByRole('button', { name: 'Next' }));
    // Up to here nothing was recorded and nothing was uploaded.
    expect(posts()).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
    await u().click(await screen.findByRole('button', { name: 'Save' }));
}

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('opens the ordinary form with the photo, and records only what the person saves', async () => {
        await mountPage();
        await fillAndSave();
        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/journal/entry-1'));

        expect(posts()).toEqual(['/api/t/acme/journal/treatments', '/api/t/acme/journal/entry-1/files']);
        const upload = calls.find((c) => c.url.endsWith('/files'))!;
        expect((upload.init!.body as FormData).get('file')).toBeInstanceOf(File);
        expect(new Headers(upload.init!.headers).get('Idempotency-Key')).toBeTruthy();
        expect(discard).toHaveBeenCalled();
    });
});

it('shows the photo on the form', async () => {
    await mountPage();
    await u().click(screen.getByRole('button', { name: 'New diary entry' }));
    expect(await screen.findByText(/attached when you save/)).toBeInTheDocument();
    expect(screen.getByAltText('The photo for this entry')).toBeInTheDocument();
});

it('says the entry is saved but the photo is not, and tries the photo alone again', async () => {
    uploadStatus = [413];
    await mountPage();
    await fillAndSave();
    expect(await screen.findByRole('alert')).toHaveTextContent('The entry is saved, but the photo was not attached');
    expect(push).not.toHaveBeenCalled();
    // The share is used up: sharing again must not offer a second entry for it.
    expect(screen.queryByRole('button', { name: 'New diary entry' })).not.toBeInTheDocument();

    await u().click(screen.getByRole('button', { name: 'Attach again' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/journal/entry-1'));
    expect(posts().filter((p) => p.endsWith('/treatments'))).toHaveLength(1);
});

it('somebody who left while the photo was going is not pulled back to the entry', async () => {
    let found!: () => void;
    lookup = new Promise((resolve) => { found = resolve; });
    await mountPage();
    await fillAndSave();
    await screen.findByText(/Attaching the photo/);
    cleanup();
    found();
    await waitFor(() => expect(posts()).toContain('/api/t/acme/journal/entry-1/files'));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(push).not.toHaveBeenCalled();
});

it('says so when the entry waits for a connection, and sends no photo', async () => {
    treatment = () => { throw new TypeError('Load failed'); };
    await mountPage();
    await fillAndSave();
    expect(await screen.findByText(/not been fully sent yet/)).toHaveTextContent('The photo is not attached');
    expect(posts()).toEqual(['/api/t/acme/journal/treatments']);
});

it('says so when the day has no such entry, instead of putting the photo on another one', async () => {
    pages[1] = { rows: [], nextCursor: null };
    await mountPage();
    await fillAndSave();
    expect(await screen.findByRole('alert')).toHaveTextContent('was not attached');
    expect(posts()).toEqual(['/api/t/acme/journal/treatments']);
});

it('CONTROL: closing the form records nothing and keeps the share', async () => {
    await mountPage();
    await u().click(screen.getByRole('button', { name: 'New diary entry' }));
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!));
    expect(posts()).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
});

it('is not offered to a person who may not write in the diary', async () => {
    await mountPage(false);
    expect(screen.queryByRole('button', { name: 'New diary entry' })).not.toBeInTheDocument();
    expect(screen.getByText(/cannot be used here/i)).toBeInTheDocument();
});
