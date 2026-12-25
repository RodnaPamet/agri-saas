/**
 * «Каталог на събитията» — the owner console for the global events catalogue
 * (#3078).
 *
 * The properties asserted are the ones that would be invisible when broken:
 *
 *   - **the times are Sofia wall-clock times.** The owner types «09:00» for a
 *     fair, and the stored instant must be 07:00Z in WINTER (UTC+2) and
 *     06:00Z in SUMMER (UTC+3).
 *     A conversion through the BROWSER's zone would be right on the owner's
 *     laptop in Sofia and wrong on the deputy's anywhere else, so it is
 *     asserted on the body that is actually sent, at both offsets.
 *   - **delete goes through the undo window** and does not touch the network
 *     until the window closes; «Отмени» puts the row back. An already-deleted
 *     event (404) counts as done, not as a failure that resurrects the row.
 *   - **both viewports render the rows**, because `tests/rendered/setup.ts`
 *     makes the app a PHONE by default and the card branch omits every column
 *     without `meta.mobileCard`.
 */
import type { TriggerUndoToastInput } from '@/components/ui/hooks/use-toast-with-undo';

let lastUndoToast: TriggerUndoToastInput | null = null;
jest.mock('@/components/ui/hooks', () => {
    const actual = jest.requireActual('@/components/ui/hooks');
    return {
        ...actual,
        useToastWithUndo: () => (cfg: TriggerUndoToastInput) => {
            lastUndoToast = cfg;
        },
    };
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () => {
    const t = Object.assign(
        (key: string, params?: Record<string, unknown>) =>
            params?.title ? `${key}:${String(params.title)}` : key,
        { has: (key: string) => key.startsWith('AGRI_EVENT_'), rich: (key: string) => key },
    );
    return { useTranslations: () => t, useLocale: () => 'bg' };
});

jest.mock('next/navigation', () => ({
    usePathname: () => '/t/platform/admin/agri-events',
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'platform' }),
}));

const apiPost = jest.fn();
const apiPatch = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => {
    const actual = jest.requireActual('@/lib/api-client');
    return {
        ...actual,
        apiGet: jest.fn(),
        apiPost: (...a: unknown[]) => apiPost(...a),
        apiPatch: (...a: unknown[]) => apiPatch(...a),
        apiDelete: (...a: unknown[]) => apiDelete(...a),
    };
});

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/platform${p}`,
    useTenantHref: () => (p: string) => `/t/platform${p}`,
    useTenantContext: () => ({ tenantSlug: 'platform', permissions: {} }),
}));

const tenantSwr = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (...a: unknown[]) => tenantSwr(...a),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';
import { AgriEventsConsoleClient } from '@/app/t/[tenantSlug]/(app)/admin/agri-events/AgriEventsConsoleClient';
import { buildAgriEventBody } from '@/app/t/[tenantSlug]/(app)/admin/agri-events/AgriEventFormModal';

// Synthetic on purpose (owner ruling 2026-12-20).
function row(over: Partial<Record<string, unknown>> = {}) {
    return {
        id: 'ev-1',
        title: 'TEST-ONLY synthetic event',
        description: null,
        category: 'fair',
        startsAt: '2099-07-01T06:00:00.000Z',
        endsAt: null,
        place: 'TEST-ONLY place',
        url: null,
        ...over,
    };
}

function mount(upcoming: unknown[], past: unknown[] = []) {
    const mutate = jest.fn();
    tenantSwr.mockImplementation(() => ({
        data: { upcoming, past },
        error: undefined,
        isLoading: false,
        mutate,
    }));
    return { mutate, ...render(
            <QueryClientProvider client={new QueryClient()}>
                <TooltipProvider delayDuration={0}>
                    <AgriEventsConsoleClient tenantSlug="platform" />
                </TooltipProvider>
            </QueryClientProvider>,
        ) };
}

/** A DatePicker value is a UTC-midnight label for the calendar day. */
const day = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);

function form(over: Record<string, unknown> = {}) {
    return {
        title: 'TEST-ONLY synthetic event',
        category: 'fair' as const,
        startDate: day('2099-07-01'),
        startTime: '09:00',
        endDate: null,
        endTime: '17:00',
        place: '',
        url: '',
        description: '',
        ...over,
    };
}

beforeEach(() => {
    lastUndoToast = null;
    apiPost.mockReset();
    apiPatch.mockReset();
    apiDelete.mockReset();
    tenantSwr.mockReset();
});
afterEach(restoreViewport);

describe('the wire body — Europe/Sofia, not the browser zone', () => {
    it('a summer 09:00 is 06:00Z (UTC+3)', () => {
        const r = buildAgriEventBody(form());
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.body.startsAt).toBe('2099-07-01T06:00:00.000Z');
        // No end date: the end time lands on the START day.
        expect(r.body.endsAt).toBe('2099-07-01T14:00:00.000Z');
    });

    it('a winter 09:00 is 07:00Z (UTC+2) — the control for the case above', () => {
        // A fixed +3 would pass the summer case alone.
        const r = buildAgriEventBody(form({ startDate: day('2099-01-15') }));
        expect(r.ok && r.body.startsAt).toBe('2099-01-15T07:00:00.000Z');
    });

    it('a multi-day event ends on its END date', () => {
        const r = buildAgriEventBody(form({ endDate: day('2099-07-03') }));
        expect(r.ok && r.body.endsAt).toBe('2099-07-03T14:00:00.000Z');
    });

    it('refuses an end before the start, a bad time, a missing date and an http:// link', () => {
        expect(buildAgriEventBody(form({ endTime: '08:00' }))).toEqual({
            ok: false,
            errors: { endTime: 'errEndBeforeStart' },
        });
        const bad = buildAgriEventBody(
            form({ title: '  ', startDate: null, startTime: '9', url: 'http://example.test/' }),
        );
        expect(bad.ok).toBe(false);
        if (bad.ok) return;
        expect(bad.errors).toMatchObject({
            title: 'errTitle',
            startDate: 'errStartDate',
            startTime: 'errTime',
            url: 'errUrl',
        });
    });

    it('sends blank optional fields as null, never as empty strings', () => {
        const r = buildAgriEventBody(form({ place: '   ' }));
        expect(r.ok && r.body.place).toBeNull();
        expect(r.ok && r.body.url).toBeNull();
    });
});

describe('the console', () => {
    for (const viewport of ['mobile', 'desktop'] as const) {
        it(`${viewport}: lists the upcoming events with their actions`, () => {
            setViewport(viewport);
            mount([row()]);
            expect(screen.getAllByText('TEST-ONLY synthetic event').length).toBeGreaterThan(0);
            expect(document.getElementById('agri-event-delete-ev-1')).not.toBeNull();
            expect(document.getElementById('agri-event-edit-ev-1')).not.toBeNull();
            expect(document.getElementById('new-agri-event-btn')).not.toBeNull();
        });

        it(`${viewport}: an empty catalogue says so, rather than rendering nothing`, () => {
            setViewport(viewport);
            mount([]);
            expect(screen.getAllByText('emptyUpcomingTitle').length).toBeGreaterThan(0);
        });
    }

    it('switches to past events', async () => {
        setViewport('desktop');
        mount([row()], [row({ id: 'ev-old', title: 'TEST-ONLY past event' })]);
        expect(screen.queryByText('TEST-ONLY past event')).toBeNull();
        await userEvent.click(screen.getByRole('radio', { name: 'tabPast' }));
        expect(screen.getAllByText('TEST-ONLY past event').length).toBeGreaterThan(0);
        expect(screen.queryByText('TEST-ONLY synthetic event')).toBeNull();
    });

    it('delete hides the row, sends NOTHING yet, and undo restores it', async () => {
        setViewport('desktop');
        mount([row()]);

        await userEvent.click(document.getElementById('agri-event-delete-ev-1')!);
        expect(lastUndoToast).not.toBeNull();
        expect(lastUndoToast!.message).toBe('deletedToast:TEST-ONLY synthetic event');
        expect(apiDelete).not.toHaveBeenCalled();
        expect(screen.queryByText('TEST-ONLY synthetic event')).toBeNull();

        act(() => {
            void lastUndoToast!.undoAction?.();
        });
        expect(screen.getAllByText('TEST-ONLY synthetic event').length).toBeGreaterThan(0);
    });

    it('the committed action DELETEs the event, and a 404 counts as done', async () => {
        setViewport('desktop');
        mount([row()]);
        await userEvent.click(document.getElementById('agri-event-delete-ev-1')!);

        apiDelete.mockResolvedValueOnce(undefined);
        await lastUndoToast!.action();
        expect(apiDelete).toHaveBeenCalledWith('/api/t/platform/admin/agri-events/ev-1');

        apiDelete.mockRejectedValueOnce(new ApiClientError('gone', 'AGRI_EVENT_NOT_FOUND', 404));
        await expect(lastUndoToast!.action()).resolves.toBeUndefined();

        // Any OTHER failure still surfaces, so the toast can restore the row.
        apiDelete.mockRejectedValueOnce(new ApiClientError('boom', 'INTERNAL', 500));
        await expect(lastUndoToast!.action()).rejects.toBeInstanceOf(ApiClientError);
    });

    it('edit opens the form pre-filled in Sofia time and PATCHes', async () => {
        setViewport('desktop');
        apiPatch.mockResolvedValue({ id: 'ev-1' });
        const { mutate } = mount([row()]);

        await userEvent.click(document.getElementById('agri-event-edit-ev-1')!);
        const title = (await screen.findByDisplayValue('TEST-ONLY synthetic event')) as HTMLInputElement;
        // 06:00Z in July is 09:00 on a Sofia clock.
        expect((document.getElementById('agri-event-start-time-input') as HTMLInputElement).value).toBe('09:00');

        await userEvent.clear(title);
        await userEvent.type(title, 'TEST-ONLY renamed');
        await userEvent.click(document.getElementById('agri-event-save-btn')!);

        await waitFor(() => expect(apiPatch).toHaveBeenCalled());
        const [url, body] = apiPatch.mock.calls[0]!;
        expect(url).toBe('/api/t/platform/admin/agri-events/ev-1');
        expect(body).toMatchObject({ title: 'TEST-ONLY renamed', startsAt: '2099-07-01T06:00:00.000Z' });
        await waitFor(() => expect(mutate).toHaveBeenCalled());
    });

    it('a coded refusal from the server is shown in its own words', async () => {
        setViewport('desktop');
        apiPatch.mockRejectedValue(new ApiClientError('x', 'AGRI_EVENT_ENDS_BEFORE_START', 400));
        mount([row()]);

        await userEvent.click(document.getElementById('agri-event-edit-ev-1')!);
        await screen.findByDisplayValue('TEST-ONLY synthetic event');
        await userEvent.click(document.getElementById('agri-event-save-btn')!);

        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('AGRI_EVENT_ENDS_BEFORE_START');
    });
});
