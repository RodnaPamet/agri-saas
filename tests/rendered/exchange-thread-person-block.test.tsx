/**
 * @jest-environment jsdom
 *
 * The person block on an exchange thread's header knows its own state (#3849).
 *
 * `data.blocked` on the thread is the EXCHANGE block — a farm refusing a buyer
 * — so the easy wrong fix is to pass that. Both cases below set the two to
 * opposite values.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

jest.mock('next-intl', () => ({ useTranslations: (ns: string) => (k: string) => `${ns}.${k}`, useLocale: () => 'en' }));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), back: jest.fn(), replace: jest.fn() }),
    usePathname: () => '/t/acme/exchange/threads/th1',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));
const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: jest.fn().mockResolvedValue({}),
    apiDelete: jest.fn(),
}));
const thread = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: thread(), isLoading: false, error: undefined, mutate: jest.fn() }),
}));

import { ThreadClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/[threadId]/ThreadClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';

import { restoreViewport, setViewport, type Viewport } from './viewport';

const provider = () => new Map();
const ui = (enabled: boolean) => (
    <SWRConfig value={{ provider }}>
        <TooltipProvider>
            <ThreadClient threadId="th1" personBlocksEnabled={enabled} />
        </TooltipProvider>
    </SWRConfig>
);

function mount(opts: { exchangeBlocked: boolean; personBlocked: boolean; enabled?: boolean }) {
    thread.mockReturnValue({
        id: 'th1', listingId: 'l1', listingCommodity: 'Wheat', role: 'inquirer',
        lastMessageAt: '2026-09-20T08:00:00.000Z', closed: false,
        blocked: opts.exchangeBlocked, counterpartyUnavailable: false, unreadCount: 0,
        olderCursor: null,
        messages: [{
            id: 'm1', senderTenantId: 't', senderUserId: 'u-them', mine: false,
            body: 'x', deleted: false, createdAt: '2026-09-20T08:00:00.000Z',
        }],
    });
    apiGet.mockResolvedValue({
        blocks: opts.personBlocked
            ? [{ blockedUserId: 'u-them', createdAt: '2026-09-20T08:00:00.000Z', name: null }]
            : [],
    });
    return render(ui(opts.enabled ?? true));
}

const VIEWPORTS: Viewport[] = ['mobile', 'desktop'];

describe.each(VIEWPORTS)('the person block on a thread header (%s)', (viewport) => {
    beforeEach(() => { setViewport(viewport); apiGet.mockReset(); });
    afterEach(restoreViewport);

    it('offers to lift a person block I made, though the farm is not refusing me', async () => {
        mount({ exchangeBlocked: false, personBlocked: true });
        expect(await screen.findByRole('button', { name: 'trustSafety.blockPerson.unblockTrigger' })).toBeInTheDocument();
    });

    it('offers to block when only the EXCHANGE block is set', async () => {
        mount({ exchangeBlocked: true, personBlocked: false });
        await screen.findByRole('button', { name: 'trustSafety.blockPerson.trigger' });
        expect(apiGet).toHaveBeenCalledWith('/api/social/blocks');
        expect(screen.queryByRole('button', { name: 'trustSafety.blockPerson.unblockTrigger' })).toBeNull();
    });

    it('knows a message that is written and not sent (#3903)', async () => {
        mount({ exchangeBlocked: false, personBlocked: false });
        expect(hasUnsavedChanges()).toBe(false);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Good day' } });
        expect(hasUnsavedChanges()).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'exchange.messaging.send' }));
        await waitFor(() => expect(hasUnsavedChanges()).toBe(false));
    });

    it('lets go of a message that can no longer be sent (#3903)', () => {
        const page = mount({ exchangeBlocked: false, personBlocked: false });
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Good day' } });
        expect(hasUnsavedChanges()).toBe(true);
        // As the five-second poll can answer.
        thread.mockReturnValue({ ...thread(), counterpartyUnavailable: true });
        page.rerender(ui(true));
        expect(screen.getByRole('textbox')).toBeDisabled();
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('asks for nothing while the flag is off', () => {
        mount({ exchangeBlocked: false, personBlocked: true, enabled: false });
        expect(apiGet).not.toHaveBeenCalled();
    });
});
