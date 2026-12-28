/**
 * Channel posts on the web: «Сигнализирай», «Блокирай потребителя» and the
 * photo / voice-note attachments other people post (pre-launch ruling
 * 2026-12-21 — the web is Android's only client).
 *
 * Unlike `p9-5-channels-ui.test.tsx`, the timeline here is the REAL one, so
 * every control is asserted through `MessageTimeline → MessageBubble` as a
 * reader meets it. That is the point: the rules being pinned (not on your own
 * post, not on a hidden one, never block a platform card, no bytes for a
 * non-member or a banned member) are enforced across three layers, and a
 * double of any one of them could pass while the screen is wrong.
 *
 * Both viewports. `setViewport('mobile')` also answers the coarse-pointer
 * probe, which is the branch where `group-hover` never fires — the reason the
 * report and block controls carry `pointer-coarse:opacity-100`.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';

import { TooltipProvider } from '@/components/ui/tooltip';

import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () => ({
    useTranslations: (ns?: string) => {
        const t = (key: string) => (ns ? `${ns}.${key}` : key);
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
    usePathname: () => '/t/acme/channels/c1',
    useSearchParams: () => new URLSearchParams(),
}));

const apiGet = jest.fn();
const apiPost = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiPut: jest.fn(),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
    apiPatch: jest.fn(),
    isOfflineError: () => false,
}));

const triggerUndo = jest.fn();
const toastError = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => (...a: unknown[]) => triggerUndo(...a),
    useToast: () => ({ error: (...a: unknown[]) => toastError(...a) }),
}));

const plainSwr = jest.fn();
jest.mock('swr', () => ({
    __esModule: true,
    default: (...a: unknown[]) => plainSwr(...a),
}));

/**
 * The report FORM is replaced: its own behaviour is P5.3's suite. What this
 * file owns is WHICH subject the page hands it, and a wrong kind here is a
 * notice the moderator receives about the wrong table.
 */
const reportOpened: { subjectKind: string; subjectId: string }[] = [];
jest.mock('@/components/trust-safety/ReportDialog', () => ({
    ReportDialog: (props: { open: boolean; subjectKind: string; subjectId: string }) => {
        if (!props.open) return null;
        reportOpened.push({ subjectKind: props.subjectKind, subjectId: props.subjectId });
        return <div data-testid="report-dialog">{`${props.subjectKind}:${props.subjectId}`}</div>;
    },
}));

import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { PostPermalinkClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/posts/[postId]/PostPermalinkClient';

const REPORT = 'trustSafety.report.triggerAria';
const BLOCK = 'chat.blockSender';

function post(over: Partial<Record<string, unknown>> = {}) {
    return {
        id: 'p1', authorUserId: 'u-other', author: { displayName: 'Иван', farmName: null },
        body: 'здравей', kind: 'POST', createdAt: '2026-12-20T09:00:00.000Z',
        deleted: false, resolvedAt: null, replyCount: 0, card: null, attachment: null,
        ...over,
    };
}

function channelRow(opts: { joined?: boolean; banned?: boolean }) {
    return {
        id: 'c1', key: 'crop:wheat', nameBg: 'Пшеница', nameEn: 'Wheat',
        kind: 'CROP', memberCount: 3, slowModeSeconds: 0,
        joined: opts.joined ?? true, banned: opts.banned ?? false,
    };
}

function mountFeed(
    posts: unknown[],
    opts: { joined?: boolean; banned?: boolean; blocks?: boolean; closed?: 'member' | 'visitor' } = {},
) {
    const mutate = jest.fn();
    plainSwr.mockImplementation((key: string) => {
        if (key === '/api/social/channels?tenantSlug=acme') {
            return {
                data: opts.closed
                    ? { channels: [], closed: opts.closed === 'member' ? [channelRow(opts)] : [] }
                    : { channels: [channelRow(opts)], closed: [] },
                error: undefined, isLoading: false, mutate: jest.fn(),
            };
        }
        return { data: { posts, hasMore: false }, error: undefined, isLoading: false, mutate };
    });
    render(
        <TooltipProvider delayDuration={0}>
            <ChannelFeedClient
                tenantSlug="acme"
                channelId="c1"
                myUserId="u-me"
                personBlocksEnabled={opts.blocks ?? true}
            />
        </TooltipProvider>,
    );
    return { mutate };
}

/** The bubble that holds a given body text — its row is the nearest `data-row-key`. */
function rowOf(text: string): HTMLElement {
    const el = screen.getByText(text).closest('[data-row-key]');
    if (!el) throw new Error(`no row for ${text}`);
    return el as HTMLElement;
}

beforeEach(() => {
    reportOpened.length = 0;
    apiGet.mockReset();
    apiPost.mockReset();
    apiDelete.mockReset();
    triggerUndo.mockReset();
    toastError.mockReset();
    // The display-name prompt above the composer probes this; a profile WITH
    // a name keeps it out of the DOM.
    apiGet.mockResolvedValue({ displayName: 'Иван Петров', published: true });
    plainSwr.mockReset();
});

afterEach(restoreViewport);

describe('report and block on channel posts', () => {
    for (const viewport of ['mobile', 'desktop'] as const) {
        it(`${viewport}: another person's post offers both controls`, () => {
            setViewport(viewport);
            mountFeed([post({ id: 'p1', body: 'чужда' })]);
            const row = rowOf('чужда');
            expect(within(row).getByRole('button', { name: REPORT })).toBeInTheDocument();
            expect(within(row).getByRole('button', { name: BLOCK })).toBeInTheDocument();
        });

        it(`${viewport}: my own post and a hidden post offer neither`, () => {
            setViewport(viewport);
            mountFeed([
                post({ id: 'mine', authorUserId: 'u-me', body: 'моя' }),
                post({ id: 'gone', deleted: true, body: '', author: null }),
            ]);
            // Control: the controls exist somewhere in a feed only when a
            // post qualifies, so their total absence means both exclusions
            // held rather than that nothing rendered.
            expect(screen.getByText('моя')).toBeInTheDocument();
            expect(screen.getByText('chat.messageDeleted')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: REPORT })).toBeNull();
            expect(screen.queryByRole('button', { name: BLOCK })).toBeNull();
        });
    }

    it('a platform CARD can be reported but its system author is never offered to a block', () => {
        mountFeed([
            post({
                id: 'card1',
                authorUserId: 'u-system',
                author: null,
                kind: 'CARD',
                body: 'заглавие',
                card: { kind: 'MYSTERY', payload: null },
            }),
        ]);
        const row = rowOf('заглавие');
        expect(within(row).getByRole('button', { name: REPORT })).toBeInTheDocument();
        expect(within(row).queryByRole('button', { name: BLOCK })).toBeNull();
    });

    it('with social.person-blocks OFF there is no block control at all — and report stays', () => {
        mountFeed([post({ body: 'чужда' })], { blocks: false });
        const row = rowOf('чужда');
        expect(within(row).getByRole('button', { name: REPORT })).toBeInTheDocument();
        expect(within(row).queryByRole('button', { name: BLOCK })).toBeNull();
    });

    it('on a phone the safety controls are VISIBLE, not hover-only', () => {
        setViewport('mobile');
        mountFeed([post({ body: 'чужда' })]);
        const row = rowOf('чужда');
        for (const name of [REPORT, BLOCK]) {
            expect(within(row).getByRole('button', { name }).className)
                .toContain('pointer-coarse:opacity-100');
        }
    });

    it('«Сигнализирай» opens the form for THAT post as CHANNEL_POST', () => {
        mountFeed([post({ id: 'p1', body: 'първа' }), post({ id: 'p2', body: 'втора' })]);
        fireEvent.click(within(rowOf('втора')).getByRole('button', { name: REPORT }));
        expect(screen.getByTestId('report-dialog')).toHaveTextContent('CHANNEL_POST:p2');
    });

    it('«Блокирай» blocks the post\'s AUTHOR through the person-block route, then refetches', async () => {
        apiPost.mockResolvedValue({});
        const { mutate } = mountFeed([post({ id: 'p9', authorUserId: 'u-ivan', body: 'чужда' })]);
        fireEvent.click(within(rowOf('чужда')).getByRole('button', { name: BLOCK }));
        // The channel-specific effect is said to the blocker before they confirm.
        expect(screen.getByText('trustSafety.blockPerson.channelEffect')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'trustSafety.blockPerson.confirm' }));
        await waitFor(() => expect(apiPost).toHaveBeenCalledWith(
            '/api/social/blocks', { blockedUserId: 'u-ivan' },
        ));
        await waitFor(() => expect(mutate).toHaveBeenCalled());
    });

    it('a failed block keeps the dialog open and says so', async () => {
        apiPost.mockRejectedValue(new Error('boom'));
        const { mutate } = mountFeed([post({ body: 'чужда' })]);
        fireEvent.click(within(rowOf('чужда')).getByRole('button', { name: BLOCK }));
        fireEvent.click(screen.getByRole('button', { name: 'trustSafety.blockPerson.confirm' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('trustSafety.blockPerson.failed');
        expect(mutate).not.toHaveBeenCalled();
    });
});

describe('«Изтрий» on your own posts (#3853)', () => {
    const DELETE = 'chat.deleteMessage';
    const undo = () => triggerUndo.mock.calls[0][0];

    for (const viewport of ['mobile', 'desktop'] as const) {
        it(`${viewport}: offered on my post only — not on another person's, not on a deleted one`, () => {
            setViewport(viewport);
            mountFeed([
                post({ id: 'mine', authorUserId: 'u-me', body: 'моя' }),
                post({ id: 'theirs', body: 'чужда' }),
                post({ id: 'gone', authorUserId: 'u-me', deleted: true, body: '', author: null }),
            ]);
            const button = within(rowOf('моя')).getByRole('button', { name: DELETE });
            // Touch has no hover, so the control must be visible there.
            expect(button.className).toContain('pointer-coarse:opacity-100');
            expect(screen.getAllByRole('button', { name: DELETE })).toHaveLength(1);
        });
    }

    it('hides the words at once, sends nothing until the undo window passes, then refetches', async () => {
        const { mutate } = mountFeed([post({ id: 'mine', authorUserId: 'u-me', body: 'моя' })]);
        fireEvent.click(screen.getByRole('button', { name: DELETE }));
        expect(screen.queryByText('моя')).toBeNull();
        expect(screen.getByText('chat.messageDeleted')).toBeInTheDocument();
        expect(apiDelete).not.toHaveBeenCalled();

        await undo().action();
        expect(apiDelete).toHaveBeenCalledWith('/api/social/channel-posts/mine');
        undo().onCommit();
        expect(mutate).toHaveBeenCalled();
    });

    it('«Отмени» and a failed delete both bring the post back; only the failure says so', () => {
        mountFeed([post({ id: 'mine', authorUserId: 'u-me', body: 'моя' })]);
        fireEvent.click(screen.getByRole('button', { name: DELETE }));
        act(() => { undo().undoAction(); });
        expect(screen.getByText('моя')).toBeInTheDocument();
        expect(toastError).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: DELETE }));
        expect(screen.queryByText('моя')).toBeNull();
        act(() => { triggerUndo.mock.calls[1][0].onError(new Error('boom')); });
        expect(screen.getByText('моя')).toBeInTheDocument();
        expect(toastError).toHaveBeenCalledWith('channels.postDeleteFailed');
    });
});

describe('attachments other people post', () => {
    const photo = { mime: 'image/jpeg', bytes: 1000, durationMs: null };
    const voice = { mime: 'audio/mp4', bytes: 2000, durationMs: 5000 };

    for (const viewport of ['mobile', 'desktop'] as const) {
        it(`${viewport}: a MEMBER sees the photo and the player, from the egress route`, () => {
            setViewport(viewport);
            mountFeed([
                post({ id: 'ph', body: 'снимка', attachment: photo }),
                post({ id: 'vo', body: '', attachment: voice }),
            ]);
            const img = screen.getByRole('img', { name: 'chat.photoAttachment' });
            expect(img.getAttribute('src')).toBe('/api/social/channel-posts/ph/attachment');
            const audio = document.querySelector('audio');
            expect(audio).not.toBeNull();
            expect(audio!.getAttribute('src')).toBe('/api/social/channel-posts/vo/attachment');
            // Nothing is downloaded until somebody presses play.
            expect(audio!.getAttribute('preload')).toBe('none');
        });
    }

    for (const state of [{ joined: false }, { joined: true, banned: true }] as const) {
        it(`no bytes are requested for ${state.joined ? 'a BANNED member' : 'a NON-member'} — one sentence instead`, () => {
            mountFeed(
                [post({ id: 'ph', body: '', attachment: photo }), post({ id: 'vo', body: '', attachment: voice })],
                state,
            );
            expect(screen.queryByRole('img')).toBeNull();
            expect(document.querySelector('audio')).toBeNull();
            expect(document.querySelector('[src*="/attachment"]')).toBeNull();
            // «Join the channel to see it» is advice a banned member cannot take.
            expect(screen.getAllByText(state.joined ? 'chat.attachmentBanned' : 'chat.attachmentMembersOnly'))
                .toHaveLength(2);
        });
    }

    it('a CLOSED channel keeps its name and photos for a member, and says why to a visitor', () => {
        mountFeed([post({ id: 'ph', body: '', attachment: photo })], { closed: 'member' });
        expect(screen.getByRole('img', { name: 'chat.photoAttachment' }))
            .toHaveAttribute('src', '/api/social/channel-posts/ph/attachment');
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Wheat');
        expect(screen.queryByRole('textbox')).toBeNull();
        cleanup();
        mountFeed([post({ id: 'ph', body: '', attachment: photo })], { closed: 'visitor' });
        expect(document.querySelector('[src*="/attachment"]')).toBeNull();
        expect(screen.getByText('chat.attachmentMembersOnly')).toBeInTheDocument();
    });

    it('a banned member is told so and shown where to appeal; nobody else is (#3785)', () => {
        mountFeed([post({})], { joined: true, banned: true });
        expect(screen.getByText('channels.bannedHere')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'channels.bannedAppeal' })).toHaveAttribute('href', '/dsa-contact');
        expect(screen.queryByRole('textbox')).toBeNull();
        cleanup();
        mountFeed([post({})], { joined: false });
        expect(screen.getByText('channels.joinToPost')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'channels.bannedAppeal' })).toBeNull();
    });

    it('a HIDDEN post renders no attachment even if one reached the client', () => {
        mountFeed([post({ id: 'gone', deleted: true, body: '', author: null, attachment: photo })]);
        expect(screen.getByText('chat.messageDeleted')).toBeInTheDocument();
        expect(screen.queryByRole('img')).toBeNull();
    });

    it('an unknown attachment type renders nothing rather than a broken element', () => {
        mountFeed([post({ body: 'файл', attachment: { mime: 'application/pdf', bytes: 1, durationMs: null } })]);
        expect(screen.getByText('файл')).toBeInTheDocument();
        expect(document.querySelector('[src*="/attachment"]')).toBeNull();
    });
});

describe('the permalink and thread view', () => {
    function mountPermalink(opts: { joined?: boolean; banned?: boolean } = {}) {
        const mutate = jest.fn();
        const mutateThread = jest.fn();
        plainSwr.mockImplementation((key: string | null) => {
            if (key === '/api/social/channels?tenantSlug=acme') {
                return { data: { channels: [channelRow(opts)] }, error: undefined, isLoading: false, mutate: jest.fn() };
            }
            if (key === '/api/social/channel-posts/root/replies') {
                return {
                    data: {
                        replies: [
                            post({ id: 'r1', authorUserId: 'u-ivan', body: 'отговор', attachment: { mime: 'image/png', bytes: 5, durationMs: null } }),
                            post({ id: 'r2', authorUserId: 'u-me', body: 'моят отговор' }),
                        ],
                        hasMore: false,
                    },
                    error: undefined, isLoading: false, mutate: mutateThread,
                };
            }
            if (key === '/api/social/channel-posts/root') {
                return {
                    data: { post: post({ id: 'root', body: 'въпрос', replyCount: 2 }), channelId: 'c1', parentPostId: null },
                    error: undefined, isLoading: false, mutate,
                };
            }
            return { data: undefined, error: undefined, isLoading: false, mutate: jest.fn() };
        });
        render(
            <TooltipProvider delayDuration={0}>
                <PostPermalinkClient
                    tenantSlug="acme"
                    channelId="c1"
                    postId="root"
                    myUserId="u-me"
                    personBlocksEnabled
                />
            </TooltipProvider>,
        );
        return { mutate, mutateThread };
    }

    for (const viewport of ['mobile', 'desktop'] as const) {
        it(`${viewport}: the post and each reply carry their own controls and media`, () => {
            setViewport(viewport);
            mountPermalink();
            expect(within(rowOf('въпрос')).getByRole('button', { name: REPORT })).toBeInTheDocument();
            expect(within(rowOf('отговор')).getByRole('button', { name: BLOCK })).toBeInTheDocument();
            expect(within(rowOf('моят отговор')).queryByRole('button', { name: REPORT })).toBeNull();
            expect(within(rowOf('моят отговор')).getByRole('button', { name: 'chat.deleteMessage' })).toBeInTheDocument();
            expect(screen.getByRole('img', { name: 'chat.photoAttachment' }).getAttribute('src'))
                .toBe('/api/social/channel-posts/r1/attachment');
        });
    }

    it('reporting a reply names the REPLY, and blocking refetches post and thread', async () => {
        apiPost.mockResolvedValue({});
        const { mutate, mutateThread } = mountPermalink();
        fireEvent.click(within(rowOf('отговор')).getByRole('button', { name: REPORT }));
        expect(screen.getByTestId('report-dialog')).toHaveTextContent('CHANNEL_POST:r1');

        fireEvent.click(within(rowOf('отговор')).getByRole('button', { name: BLOCK }));
        fireEvent.click(screen.getByRole('button', { name: 'trustSafety.blockPerson.confirm' }));
        await waitFor(() => expect(apiPost).toHaveBeenCalledWith('/api/social/blocks', { blockedUserId: 'u-ivan' }));
        await waitFor(() => {
            expect(mutate).toHaveBeenCalled();
            expect(mutateThread).toHaveBeenCalled();
        });
    });

    it('a banned member gets no attachment bytes on the thread either', () => {
        mountPermalink({ joined: true, banned: true });
        expect(screen.queryByRole('img')).toBeNull();
        expect(screen.getByText('chat.attachmentBanned')).toBeInTheDocument();
    });
});
