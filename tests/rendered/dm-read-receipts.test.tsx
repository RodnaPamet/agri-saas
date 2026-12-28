/**
 * «Видяно» on the web (OD19, #3859): shown under one message with its hour,
 * told to the server only for what was really in front of the person, and the
 * switch in «Профил».
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';

import { TooltipProvider } from '@/components/ui/tooltip';

import { installInView, setInView, setTabHidden } from './in-view';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () => {
    const catalogue = jest.requireActual('../../messages/bg/app.json');
    return {
        useTranslations: (ns: string) => (key: string, vars: Record<string, string> = {}) => {
            const value = `${ns}.${key}`.split('.').reduce<unknown>(
                (node, part) => (node as Record<string, unknown> | undefined)?.[part], catalogue);
            if (typeof value !== 'string') throw new Error(`no Bulgarian text for ${ns}.${key}`);
            return value.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name]));
        },
        useLocale: () => 'bg',
    };
});
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn() }),
    usePathname: () => '/t/acme/exchange/threads',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantSlug: 'acme' }),
}));
const apiPost = jest.fn();
const apiPut = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: jest.fn(),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiPut: (...a: unknown[]) => apiPut(...a),
}));
const toastError = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => jest.fn(),
    useToast: () => ({ error: (...a: unknown[]) => toastError(...a) }),
}));
const plainSwr = jest.fn();
jest.mock('swr', () => ({ __esModule: true, default: (...a: unknown[]) => plainSwr(...a) }));

import { ReadReceiptsCard } from '@/app/account/profile/ReadReceiptsCard';
import { DmConversationClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/dm/[conversationId]/DmConversationClient';

const ME = 'user-me';
const THEM = 'user-them';
const READ = '/api/social/conversations/c1/read';

const msg = (id: string, senderUserId: string, createdAt: string, over: Record<string, unknown> = {}) => ({
    id, senderUserId, body: `текст ${id}`, createdAt, editedAt: null, deletedAt: null, reactions: [],
    attachment: null, linkCard: null, replyTo: null, ...over,
});
const TWO_OF_MINE = [
    msg('a', ME, '2026-12-20T09:00:00.000Z'),
    msg('b', ME, '2026-12-20T09:05:00.000Z'),
];

function mount(messages: unknown[], over: Record<string, unknown> = {}) {
    const answer = (list: unknown[], more = over) => plainSwr.mockImplementation(() => ({
        data: {
            blocks: [], id: 'c1', state: 'ACCEPTED', initiatedByUserId: THEM,
            counterparty: { userId: THEM, displayName: 'Иван Петров', farmName: null },
            lastMessageAt: null, lastReadAt: '2026-12-21T00:00:00.000Z', readReceipt: null,
            olderCursor: null, hasOlder: false, ...more, messages: list,
        },
        error: undefined, isLoading: false, mutate: jest.fn(),
    }));
    const tree = () => (
        <TooltipProvider delayDuration={0}>
            <DmConversationClient conversationId="c1" myUserId={ME} personBlocksEnabled={false} />
        </TooltipProvider>
    );
    answer(messages);
    const view = render(tree());
    return { poll: (list: unknown[], more?: Record<string, unknown>) => { answer(list, more); view.rerender(tree()); } };
}
const row = (id: string) => document.querySelector<HTMLElement>(`[data-row-key="${id}"]`)!;
const reads = () => apiPost.mock.calls.filter(([url]) => url === READ).map(([, body]) => body.readAt);

beforeEach(() => {
    setViewport('mobile');
    installInView();
    jest.clearAllMocks();
    apiPost.mockResolvedValue({});
    apiPut.mockResolvedValue({});
});
afterEach(restoreViewport);

describe.each(['desktop', 'mobile'] as const)('«Видяно» under a message (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('is on the one message the server names, with the hour in Sofia', () => {
        mount(TWO_OF_MINE, { readReceipt: { messageId: 'b', readAt: '2026-12-20T12:32:10.000Z' } });
        expect(within(row('b')).getByText('Видяно 14:32')).toBeInTheDocument();
        expect(within(row('a')).queryByText(/Видяно/)).toBeNull();
    });

    it('says the day as well when it was seen on another one', () => {
        mount(TWO_OF_MINE, { readReceipt: { messageId: 'b', readAt: '2026-12-22T12:32:10.000Z' } });
        const text = within(row('b')).getByText(/^Видяно /).textContent!;
        expect(text).toContain('22');
        expect(text).toContain('14:32');
    });

    it('is absent when the server gives none, or a server older than it sends no field', () => {
        const { poll } = mount(TWO_OF_MINE);
        expect(screen.queryByText(/Видяно/)).toBeNull();
        poll(TWO_OF_MINE, { readReceipt: undefined });
        expect(screen.queryByText(/Видяно/)).toBeNull();
    });
});

describe('telling the server what was read', () => {
    const first = msg('m1', THEM, '2026-12-20T09:00:00.000Z');
    const second = msg('m2', THEM, '2026-12-20T09:10:00.000Z');

    it('sends the newest message\'s own time, once, and again when another arrives', () => {
        const { poll } = mount([first]);
        expect(reads()).toEqual([first.createdAt]);
        poll([{ ...first }]);
        expect(reads()).toHaveLength(1);
        poll([first, second]);
        expect(reads()).toEqual([first.createdAt, second.createdAt]);
    });

    it('says nothing for somebody who has scrolled away, until they are back', () => {
        const { poll } = mount([first]);
        setInView(false);
        poll([first, second]);
        expect(reads()).toEqual([first.createdAt]);
        setInView(true);
        expect(reads()).toEqual([first.createdAt, second.createdAt]);
    });

    it('says nothing in a tab nobody is looking at, until they look', () => {
        setTabHidden(true);
        mount([first]);
        expect(reads()).toEqual([]);
        setTabHidden(false);
        expect(reads()).toEqual([first.createdAt]);
    });

    it('does not ask for each message the reader sends', () => {
        const mine = msg('m3', ME, '2026-12-20T09:20:00.000Z');
        const { poll } = mount([first]);
        poll([first, mine]);
        expect(reads()).toEqual([first.createdAt]);
        const third = msg('m4', THEM, '2026-12-20T09:30:00.000Z');
        poll([first, mine, third]);
        expect(reads()).toEqual([first.createdAt, third.createdAt]);
    });

    it('tries again by itself after a failure, with nothing else happening', async () => {
        jest.useFakeTimers();
        try {
            apiPost.mockRejectedValueOnce(new Error('offline'));
            mount([first]);
            await act(async () => undefined);
            expect(reads()).toHaveLength(1);
            await act(async () => { jest.advanceTimersByTime(15_000); });
            expect(reads()).toHaveLength(2);
            await act(async () => { jest.advanceTimersByTime(60_000); });
            expect(reads()).toHaveLength(2);
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('the switch in «Профил»', () => {
    it('says it works both ways, and writes what was chosen', async () => {
        render(<ReadReceiptsCard initialEnabled />);
        expect(screen.getByText(/но и Вие няма да виждате/)).toBeInTheDocument();
        const toggle = screen.getByRole('switch', { name: 'Показвай „Видяно“' });
        expect(toggle).toBeChecked();
        fireEvent.click(toggle);
        await waitFor(() => expect(apiPut).toHaveBeenCalledWith('/api/account/read-receipts', { enabled: false }));
        expect(toggle).not.toBeChecked();
    });

    it('goes back and says so when it was not saved', async () => {
        apiPut.mockRejectedValue(new Error('offline'));
        render(<ReadReceiptsCard initialEnabled={false} />);
        fireEvent.click(screen.getByRole('switch'));
        await waitFor(() => expect(toastError).toHaveBeenCalled());
        expect(screen.getByRole('switch')).not.toBeChecked();
    });
});
