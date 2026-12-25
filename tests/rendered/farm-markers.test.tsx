/**
 * The farm's map markers on the web (#3664). Asserted where a regression
 * would be invisible:
 *   - a READER (a MECHANISATOR included, owner 2026-12-21) gets no way to add
 *     one — the hold handler is absent, not merely ignored;
 *   - a writer's hold opens the form, and saving POSTs the point it was held at;
 *   - removing goes through the undo window: the pin goes at once, nothing is
 *     sent until the window closes, and «Отмени» puts the pin back.
 * Synthetic points and notes only.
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

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

jest.mock('next-intl', () => {
    const t = (key: string) => key;
    return { useTranslations: () => t, useLocale: () => 'bg' };
});

jest.mock('next/navigation', () => ({
    usePathname: () => '/t/farm/locations/loc-1',
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'farm' }),
}));

const apiPost = jest.fn();
const apiPatch = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => {
    const actual = jest.requireActual('@/lib/api-client');
    return {
        ...actual,
        apiPost: (...a: unknown[]) => apiPost(...a),
        apiPatch: (...a: unknown[]) => apiPatch(...a),
        apiDelete: (...a: unknown[]) => apiDelete(...a),
    };
});

let canWrite = true;
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/farm${p}`,
    useTenantContext: () => ({ tenantSlug: 'farm', permissions: { canWrite } }),
}));

const mutate = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({
        data: { markers: [{ id: 'mk-1', lat: 42.5, lon: 25.1, note: 'Синтетично: мокро петно', hasPhoto: false }] },
        mutate,
    }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';
import { restoreViewport, setViewport } from './viewport';
import { markerLabel, useFarmMarkers } from '@/components/locations/FarmMarkers';

/** The page's use of the hook, without the map: a button per pin, a hold button. */
function Harness() {
    const m = useFarmMarkers();
    return (
        <TooltipProvider>
            {m.pins.map((p) => (
                <button key={p.id} type="button" onClick={() => m.onOpen(p.id)}>{`pin:${p.label}`}</button>
            ))}
            {m.onHold && (
                <button type="button" onClick={() => m.onHold?.({ lon: 25.2, lat: 42.6 })}>hold</button>
            )}
            {m.dialogs}
        </TooltipProvider>
    );
}

beforeEach(() => {
    canWrite = true;
    lastUndoToast = null;
    apiPost.mockReset().mockResolvedValue({ id: 'mk-2', lat: 42.6, lon: 25.2, note: 'нов', hasPhoto: false });
    apiPatch.mockReset();
    apiDelete.mockReset().mockResolvedValue(undefined);
    mutate.mockReset();
});

describe('markerLabel', () => {
    it('is the note’s first line, short, or the fallback', () => {
        expect(markerLabel('  Камък\nвтори ред', 'Маркер')).toBe('Камък');
        expect(markerLabel('   ', 'Маркер')).toBe('Маркер');
        expect(markerLabel('а'.repeat(80), 'Маркер')).toHaveLength(60);
    });
});

describe.each(['mobile', 'desktop'] as const)('farm markers on the web (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    it('gives a reader no way to add one', () => {
        canWrite = false;
        render(<Harness />);
        expect(screen.getByText('pin:Синтетично: мокро петно')).toBeInTheDocument();
        expect(screen.queryByText('hold')).toBeNull();
    });

    it('a writer’s hold opens the form, and saving posts the held point', async () => {
        const user = userEvent.setup();
        render(<Harness />);
        await user.click(screen.getByText('hold'));
        await user.type(screen.getByRole('textbox'), 'Синтетичен камък');
        await user.click(screen.getByRole('button', { name: 'save' }));
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(apiPost).toHaveBeenCalledWith('/api/t/farm/map-markers', { lon: 25.2, lat: 42.6, note: 'Синтетичен камък' }, undefined, {
            headers: { 'Idempotency-Key': expect.any(String) },
        });
    });

    it('knows a note that was changed and not saved (#3903)', async () => {
        const user = userEvent.setup();
        render(<Harness />);
        await user.click(screen.getByText('pin:Синтетично: мокро петно'));
        const note = await screen.findByRole('textbox');
        expect(hasUnsavedChanges()).toBe(false);
        await user.type(note, ' и камък');
        expect(hasUnsavedChanges()).toBe(true);
        await user.click(screen.getByRole('button', { name: 'save' }));
        await waitFor(() => expect(hasUnsavedChanges()).toBe(false));
    });

    it('removes through the undo window, and «Отмени» puts the pin back', async () => {
        const user = userEvent.setup();
        render(<Harness />);
        await user.click(screen.getByText('pin:Синтетично: мокро петно'));
        await user.click(await screen.findByRole('button', { name: 'remove' }));
        expect(screen.queryByText('pin:Синтетично: мокро петно')).toBeNull();
        expect(apiDelete).not.toHaveBeenCalled();
        expect(lastUndoToast?.message).toBe('removed');

        await act(async () => { await lastUndoToast?.undoAction?.(); });
        expect(screen.getByText('pin:Синтетично: мокро петно')).toBeInTheDocument();

        await act(async () => { await lastUndoToast?.action(); });
        expect(apiDelete).toHaveBeenCalledWith('/api/t/farm/map-markers/mk-1');
    });
});
