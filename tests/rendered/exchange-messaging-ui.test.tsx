/**
 * The exchange messaging screens — inbox and conversation.
 *
 * Covered behaviourally, not for a coverage number. These assert the four
 * rules that are invisible when broken:
 *
 *   - a RETRACTED message keeps its place and shows the tombstone, never its
 *     body. The server already nulls `body`, so a component that rendered it
 *     anyway would look right in every manual test and leak on the one row
 *     that mattered.
 *   - a failed send KEEPS the draft. Clearing optimistically loses what the
 *     operator typed to a dropped connection, and nothing on screen would say
 *     so afterwards.
 *   - a CLOSED thread has no composer at all — not a disabled one.
 *   - a thread whose OTHER PARTY cannot answer says so and DISABLES the
 *     composer (#2755) — disabled rather than absent, because the notice has
 *     to have something to explain, and a vanished composer reads as a broken
 *     screen rather than a closed door.
 *   - the read receipt fires ONCE per mount, not once per poll. The endpoint
 *     is monotonic so a repeat is harmless, which is exactly why a regression
 *     here would never surface as a bug report.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

jest.mock('next-intl', () => ({
    useTranslations: () => {
        const t = (key: string) => key;
        (t as unknown as { rich: (k: string) => string }).rich = (key: string) => key;
        return t;
    },
    useLocale: () => 'en',
}));

jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(), refresh: jest.fn(), replace: jest.fn(),
        back: jest.fn(), forward: jest.fn(), prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/exchange/threads',
    useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));

const apiPost = jest.fn();
const apiDelete = jest.fn();
const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPatch: jest.fn(),
}));

const swr = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (...a: unknown[]) => swr(...a),
}));

import { ThreadsClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/ThreadsClient';
import { ThreadClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/[threadId]/ThreadClient';

const mutate = jest.fn();
function swrReturns(data: unknown, over: Record<string, unknown> = {}) {
    swr.mockReturnValue({ data, isLoading: false, error: undefined, mutate, ...over });
}

function msg(over: Record<string, unknown> = {}) {
    return {
        id: 'm1', senderTenantId: 't-them', mine: false,
        body: 'Имате ли още налично?', deleted: false,
        createdAt: '2026-09-20T08:00:00.000Z', ...over,
    };
}
function thread(over: Record<string, unknown> = {}) {
    return {
        id: 'th1', listingId: 'l1', listingCommodity: 'Wheat',
        role: 'seller', lastMessageAt: '2026-09-20T08:00:00.000Z',
        closed: false, blocked: false, counterpartyUnavailable: false,
        unreadCount: 1, olderCursor: null, messages: [msg()], ...over,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    apiPost.mockResolvedValue({});
    apiDelete.mockResolvedValue(undefined);
    apiGet.mockReset();
});

describe('inbox', () => {
    it('shows both sides in one list, and flags the unread one', () => {
        swrReturns({
            threads: [
                { id: 'a', listingId: 'l1', listingCommodity: 'Wheat', role: 'seller',
                  listingRegionName: 'Plovdiv', listingQuantityTonnes: '100.000',
                  sellerDisplayName: 'Acme Farm',
                  lastMessageAt: '2026-09-20T08:00:00.000Z', closed: false, hasUnread: true },
                { id: 'b', listingId: 'l2', listingCommodity: 'Barley', role: 'inquirer',
                  listingRegionName: 'Dobrich', listingQuantityTonnes: '40.500',
                  sellerDisplayName: null,
                  lastMessageAt: '2026-09-19T08:00:00.000Z', closed: false, hasUnread: false },
            ],
        });
        render(<ThreadsClient exchange directMessages={false} />);

        expect(screen.getByText('Wheat')).toBeInTheDocument();
        expect(screen.getByText('Barley')).toBeInTheDocument();
        // One inbox, both roles — the point of the screen.
        expect(screen.getByText('roleSeller')).toBeInTheDocument();
        expect(screen.getByText('roleInquirer')).toBeInTheDocument();
        // Exactly one unread badge: a component that rendered it unconditionally
        // would still pass an `exists` assertion.
        expect(screen.getAllByText('unread')).toHaveLength(1);
    });

    it('a row says WHICH listing it is about, not just the commodity', () => {
        // Two wheat listings used to render as two identical rows. Region and
        // tonnage are what separate them; the seller name is a bonus and is
        // absent on the second row, which must still be distinguishable.
        swrReturns({
            threads: [
                { id: 'a', listingId: 'l1', listingCommodity: 'Wheat', role: 'seller',
                  listingRegionName: 'Plovdiv', listingQuantityTonnes: '100.000',
                  sellerDisplayName: 'Acme Farm',
                  lastMessageAt: '2026-09-20T08:00:00.000Z', closed: false, hasUnread: false },
                { id: 'b', listingId: 'l2', listingCommodity: 'Wheat', role: 'inquirer',
                  listingRegionName: 'Dobrich', listingQuantityTonnes: '40.500',
                  sellerDisplayName: null,
                  lastMessageAt: '2026-09-19T08:00:00.000Z', closed: false, hasUnread: false },
            ],
        });
        render(<ThreadsClient exchange directMessages={false} />);

        expect(screen.getByText(/Plovdiv/)).toBeInTheDocument();
        expect(screen.getByText(/Dobrich/)).toBeInTheDocument();
        expect(screen.getByText(/100 unitTonne/)).toBeInTheDocument();
        expect(screen.getByText(/40\.5 unitTonne/)).toBeInTheDocument();
        expect(screen.getByText(/Acme Farm/)).toBeInTheDocument();
        // Both rows are the same commodity — the point of the test.
        expect(screen.getAllByText('Wheat')).toHaveLength(2);
    });

    it('polls — an inbox that never refreshes is not an inbox', () => {
        swrReturns({ threads: [] });
        render(<ThreadsClient exchange directMessages={false} />);
        expect(swr).toHaveBeenCalledWith('/exchange/threads', { refreshInterval: 30_000 });
        expect(screen.getByText('inboxEmpty')).toBeInTheDocument();
    });
});

describe('conversation', () => {
    it('shows a retracted message as a tombstone and never its body', () => {
        swrReturns(thread({
            messages: [
                msg({ id: 'm1', body: 'still here' }),
                // Deliberately ADVERSARIAL: the server nulls `body` on delete,
                // so this row cannot arrive from our own API. It is shaped this
                // way to pin that the component keys on the `deleted` FLAG and
                // not on body-nullity — with `body: null` the assertion has no
                // teeth, because `m.body ?? tombstone` renders identically and
                // a mutation to exactly that passed.
                msg({ id: 'm2', mine: true, body: 'retracted text', deleted: true }),
            ],
        }));
        render(<ThreadClient threadId="th1" />);

        expect(screen.getByText('still here')).toBeInTheDocument();
        expect(screen.getByText('deleted')).toBeInTheDocument();
        expect(screen.queryByText('retracted text')).not.toBeInTheDocument();
        // The retraction keeps its place rather than vanishing.
        expect(screen.getAllByText(/you|them/)).toHaveLength(2);
        // A retracted message offers no "remove" — there is nothing left.
        expect(screen.queryByText('remove')).not.toBeInTheDocument();
    });

    it('KEEPS the draft when the send fails', async () => {
        const user = userEvent.setup();
        swrReturns(thread());
        // Reject the SEND only. `mockRejectedValueOnce` would have been
        // consumed by the read receipt, which fires first on mount and
        // swallows its own errors — the send would then have SUCCEEDED and
        // this test would have been asserting nothing.
        apiPost.mockImplementation((url: unknown) =>
            String(url).endsWith('/messages')
                ? Promise.reject(new Error('network'))
                : Promise.resolve({}),
        );
        render(<ThreadClient threadId="th1" />);

        const box = screen.getByPlaceholderText('composerPlaceholder');
        await user.type(box, 'Да, 40 тона.');
        await user.click(screen.getByRole('button', { name: 'send' }));

        expect(await screen.findByText('sendFailed')).toBeInTheDocument();
        // The whole point: the text survives the failure.
        expect(box).toHaveValue('Да, 40 тона.');
    });

    it('clears the draft only once the send succeeds', async () => {
        const user = userEvent.setup();
        swrReturns(thread());
        render(<ThreadClient threadId="th1" />);

        const box = screen.getByPlaceholderText('composerPlaceholder');
        await user.type(box, 'Да, 40 тона.');
        await user.click(screen.getByRole('button', { name: 'send' }));

        await waitFor(() => expect(box).toHaveValue(''));
        expect(apiPost).toHaveBeenCalledWith(
            '/api/t/acme/exchange/threads/th1/messages',
            { body: 'Да, 40 тона.' },
        );
    });

    it('a closed thread KEEPS its composer — sending is the way back', () => {
        // This assertion was the exact opposite when closing was unwired: with
        // no close action, "closed" could only ever be a dead end, so hiding
        // the composer looked right. Now that either party can close, hiding it
        // would let one side lock the other out of a negotiation. Sending
        // reopens, so the composer IS the reopen affordance.
        swrReturns(thread({ closed: true }));
        render(<ThreadClient threadId="th1" />);

        expect(screen.getByText('closed')).toBeInTheDocument(); // meta status
        expect(screen.getByText('closedHint')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('composerPlaceholder')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'send' })).toBeInTheDocument();
        // Nothing to close that is already closed.
        expect(screen.queryByRole('button', { name: 'closeThread' })).not.toBeInTheDocument();
    });

    it('offers "close" only while the thread is open', async () => {
        const user = userEvent.setup();
        swrReturns(thread({ closed: false }));
        render(<ThreadClient threadId="th1" />);

        const btn = screen.getByRole('button', { name: 'closeThread' });
        expect(screen.queryByText('closedHint')).not.toBeInTheDocument();

        await user.click(btn);
        await waitFor(() =>
            expect(apiPost).toHaveBeenCalledWith('/api/t/acme/exchange/threads/th1/close', {}),
        );
    });

    it('marks read once per mount, not once per render', async () => {
        swrReturns(thread());
        const { rerender } = render(<ThreadClient threadId="th1" />);
        await waitFor(() =>
            expect(apiPost).toHaveBeenCalledWith('/api/t/acme/exchange/threads/th1/read', {}),
        );

        rerender(<ThreadClient threadId="th1" />);
        rerender(<ThreadClient threadId="th1" />);
        const reads = apiPost.mock.calls.filter(([url]) => String(url).endsWith('/read'));
        expect(reads).toHaveLength(1);
    });

    it('does not claim a read receipt before the thread has loaded', () => {
        swrReturns(undefined, { isLoading: true });
        render(<ThreadClient threadId="th1" />);
        // A receipt for a thread that may 404 would be a lie.
        expect(apiPost).not.toHaveBeenCalled();
    });
});


describe('blocking, from the seller side only', () => {
    it('the SELLER is offered the block control', async () => {
        const user = userEvent.setup();
        swrReturns(thread({ role: 'seller', blocked: false }));
        render(<ThreadClient threadId="th1" />);

        await user.click(screen.getByRole('button', { name: 'blockParty' }));
        await waitFor(() =>
            expect(apiPost).toHaveBeenCalledWith('/api/t/acme/exchange/threads/th1/block', {}),
        );
    });

    it('the BUYER is not — there is no mirror control', () => {
        swrReturns(thread({ role: 'inquirer', blocked: false }));
        render(<ThreadClient threadId="th1" />);
        expect(screen.queryByRole('button', { name: 'blockParty' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'unblockParty' })).not.toBeInTheDocument();
    });

    it('a blocked thread reads differently on each side', () => {
        swrReturns(thread({ role: 'seller', blocked: true }));
        const { unmount } = render(<ThreadClient threadId="th1" />);
        // The seller is told what THEY did, and is offered the undo.
        expect(screen.getByText('blockedNotice')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'unblockParty' })).toBeInTheDocument();
        unmount();

        swrReturns(thread({ role: 'inquirer', blocked: true }));
        render(<ThreadClient threadId="th1" />);
        // The buyer is told why their composer will refuse, rather than being
        // left to type into a void and collect an error.
        expect(screen.getByText('blockedForYou')).toBeInTheDocument();
        expect(screen.queryByText('blockedNotice')).not.toBeInTheDocument();
    });

    it('unblock uses DELETE, not another POST', async () => {
        const user = userEvent.setup();
        swrReturns(thread({ role: 'seller', blocked: true }));
        render(<ThreadClient threadId="th1" />);

        await user.click(screen.getByRole('button', { name: 'unblockParty' }));
        await waitFor(() =>
            expect(apiDelete).toHaveBeenCalledWith('/api/t/acme/exchange/threads/th1/block'),
        );
        expect(apiPost).not.toHaveBeenCalledWith('/api/t/acme/exchange/threads/th1/block', {});
    });
});


describe('scrolling back', () => {
    it('offers "load older" only when there IS an older page', () => {
        swrReturns(thread({ olderCursor: null }));
        const { unmount } = render(<ThreadClient threadId="th1" />);
        expect(screen.queryByRole('button', { name: 'loadOlder' })).not.toBeInTheDocument();
        unmount();

        swrReturns(thread({ olderCursor: 'CURSOR1' }));
        render(<ThreadClient threadId="th1" />);
        expect(screen.getByRole('button', { name: 'loadOlder' })).toBeInTheDocument();
    });

    it('PREPENDS each older page, so two loads read oldest-first', async () => {
        // TWO loads, deliberately. With a single older page, prepending and
        // appending produce identical output — the first version of this test
        // asserted the order and a prepend/append mutation passed it.
        const user = userEvent.setup();
        swrReturns(thread({ olderCursor: 'CURSOR1', messages: [msg({ id: 'm_new', body: 'newest' })] }));
        apiGet
            .mockResolvedValueOnce({
                ...thread({ olderCursor: 'CURSOR2' }),
                messages: [msg({ id: 'm_mid', body: 'middle line' })],
            })
            .mockResolvedValueOnce({
                ...thread({ olderCursor: null }),
                messages: [msg({ id: 'm_old', body: 'oldest line' })],
            });
        render(<ThreadClient threadId="th1" />);

        await user.click(screen.getByRole('button', { name: 'loadOlder' }));
        await waitFor(() => expect(screen.getByText('middle line')).toBeInTheDocument());
        await user.click(screen.getByRole('button', { name: 'loadOlder' }));
        await waitFor(() => expect(screen.getByText('oldest line')).toBeInTheDocument());

        const bodies = screen.getAllByText(/oldest line|middle line|newest/).map((n) => n.textContent);
        expect(bodies).toEqual(['oldest line', 'middle line', 'newest']);
        expect(apiGet).toHaveBeenNthCalledWith(1, '/api/t/acme/exchange/threads/th1?before=CURSOR1');
        expect(apiGet).toHaveBeenNthCalledWith(2, '/api/t/acme/exchange/threads/th1?before=CURSOR2');
    });

    it('stops offering the button once the start is reached', async () => {
        const user = userEvent.setup();
        swrReturns(thread({ olderCursor: 'CURSOR1' }));
        // The older page reports null: there is nothing before it.
        apiGet.mockResolvedValue({ ...thread({ olderCursor: null }), messages: [] });
        render(<ThreadClient threadId="th1" />);

        await user.click(screen.getByRole('button', { name: 'loadOlder' }));
        await waitFor(() =>
            expect(screen.queryByRole('button', { name: 'loadOlder' })).not.toBeInTheDocument(),
        );
    });
});

describe('#2755 — the other party cannot answer', () => {
    it('says so, and DISABLES the composer rather than removing it', async () => {
        swrReturns(thread({ counterpartyUnavailable: true }));
        render(<ThreadClient threadId="th1" />);

        expect(await screen.findByText('counterpartyUnavailable')).toBeInTheDocument();

        // Disabled, not gone. A CLOSED thread removes the composer; this one
        // keeps it, because the sentence above is an explanation and an
        // explanation needs its subject on screen.
        const box = screen.getByPlaceholderText('composerPlaceholder');
        expect(box).toBeDisabled();
        expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
    });

    it('CONTROL — an available counterparty gets no notice and a live composer', () => {
        // Without this the assertions above are satisfied by a screen that
        // always shows the notice and always disables the box.
        swrReturns(thread({ counterpartyUnavailable: false }));
        render(<ThreadClient threadId="th1" />);

        expect(screen.queryByText('counterpartyUnavailable')).not.toBeInTheDocument();
        expect(screen.getByPlaceholderText('composerPlaceholder')).not.toBeDisabled();
    });

    it('does not send even if the button is reached', async () => {
        // Belt and braces for the client half: the server refuses with
        // THREAD_COUNTERPARTY_UNAVAILABLE regardless, but a disabled control
        // that still fires on click is a disabled control in appearance only.
        swrReturns(thread({ counterpartyUnavailable: true }));
        render(<ThreadClient threadId="th1" />);

        await userEvent.click(screen.getByRole('button', { name: 'send' }));

        // Named, not `not.toHaveBeenCalled()`. The screen marks itself READ on
        // mount through the same `apiPost`, so the broad assertion failed on a
        // call to `…/read` — a true observation about the wrong request. The
        // property is that no MESSAGE was posted.
        const posted = apiPost.mock.calls.map((c) => String(c[0]));
        expect(posted.some((u) => u.endsWith('/messages'))).toBe(false);
        // Control: the mount-time read receipt DID go, so the mock is live and
        // "no message was sent" is not "nothing happened at all".
        expect(posted.some((u) => u.endsWith('/read'))).toBe(true);
    });
});
