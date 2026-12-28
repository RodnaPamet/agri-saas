/**
 * Rendered: the channel controls in the moderation console (#3858).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';
import { SWRConfig } from 'swr';

const apiGet = jest.fn();
const apiPatch = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
    usePathname: () => '/',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPatch: (...a: unknown[]) => apiPatch(...a),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    ...jest.requireActual('@/lib/tenant-context-provider'),
    useTenantApiUrl: () => (path: string) => `/api/t/platform${path}`,
    useTenantContext: () => ({ tenantSlug: 'platform' }),
}));

import { ChannelSettings } from '@/app/t/[tenantSlug]/(app)/admin/moderation/ChannelSettings';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';

import { restoreViewport, setViewport } from './viewport';

const channel = (id: string, nameEn: string, over: object = {}) => ({
    id, key: `topic:${id}`, nameBg: `бг ${id}`, nameEn, memberCount: 3,
    slowModeSeconds: 0, archivedAt: null as string | null, ...over,
});
let channels: ReturnType<typeof channel>[];

beforeEach(() => {
    setViewport('desktop');
    channels = [channel('c1', 'Wheat'), channel('c2', 'Help', { slowModeSeconds: 60, archivedAt: '2026-12-20T09:00:00.000Z' })];
    apiGet.mockReset().mockImplementation(async () => ({ channels }));
    apiPatch.mockReset().mockImplementation(async (url: string, body: { slowModeSeconds?: number; archived?: boolean }) => {
        const now = channels.find((c) => url.endsWith(c.id))!;
        return {
            ...now,
            slowModeSeconds: body.slowModeSeconds ?? now.slowModeSeconds,
            archivedAt: body.archived === undefined ? now.archivedAt : body.archived ? '2026-12-28T09:00:00.000Z' : null,
        };
    });
});
afterEach(restoreViewport);

const open = async (name: string) => {
    render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
            <TooltipProvider><ChannelSettings /></TooltipProvider>
        </SWRConfig>,
    );
    fireEvent.click(await screen.findByRole('combobox'));
    fireEvent.click(await screen.findByText(name));
};
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('lists what is not normal, before anything is chosen', async () => {
    await open('Wheat');
    expect(screen.getByText('Help: closed, 1 min wait')).toBeInTheDocument();
});

it('saves a wait only when asked to', async () => {
    await open('Wheat');
    expect(screen.getByRole('button', { name: 'Save the wait' })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: '5 min' }));
    expect(apiPatch).not.toHaveBeenCalled();
    press('Save the wait');
    await screen.findByText('The wait has been changed.');
    expect(apiPatch).toHaveBeenCalledWith('/api/t/platform/admin/moderation/channels/c1', { slowModeSeconds: 300 });
    expect(screen.getByText(/Wheat: 5 min wait/)).toBeInTheDocument();
});

it('closes a channel after a question, and opens it again without one', async () => {
    await open('Wheat');
    press('Close the channel');
    expect(apiPatch).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close the channel' }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith(expect.stringMatching(/c1$/), { archived: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open the channel again' }));
    await waitFor(() => expect(apiPatch).toHaveBeenLastCalledWith(expect.stringMatching(/c1$/), { archived: false }));
});

it('says why a change was refused', async () => {
    apiPatch.mockRejectedValue(new ApiClientError('No such channel.', 'CHANNEL_NOT_FOUND', 404));
    await open('Help');
    press('Open the channel again');
    expect(await screen.findByText('No such channel.')).toBeInTheDocument();
});
