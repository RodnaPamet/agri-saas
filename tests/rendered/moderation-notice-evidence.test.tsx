/**
 * @jest-environment jsdom
 *
 * «Отвори запазеното копие» in the moderation console (#3758, part 1).
 *
 * Mounted through the real queue, because WHERE the control appears is part
 * of the contract: only on a notice with a captured copy (opening nothing
 * would write an audit entry for no reason), fetched only on a click (the
 * queue carries no bodies), and the server's `MODERATION_EVIDENCE_UNRECORDED`
 * must read as "not shown", never as an empty copy.
 */
import { readCatalogue } from '../helpers/catalogue';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

const messages = readCatalogue('en');

jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(), replace: jest.fn(), back: jest.fn(),
        forward: jest.fn(), refresh: jest.fn(), prefetch: jest.fn(),
    }),
    usePathname: () => '/t/platform/admin/moderation',
    useSearchParams: () => new URLSearchParams(),
}));

const notice = (id: string, snapshot: { capturedAt: string; captureError: string | null } | null) => ({
    id,
    createdAt: '2026-12-20T08:00:00.000Z',
    subjectKind: 'DIRECT_MESSAGE',
    subjectId: `dm-${id}`,
    reasonCode: 'HARASSMENT_OR_HATE',
    status: 'RECEIVED',
    anonymous: false,
    detail: null,
    snapshot,
    subjectNoticeCount: 1,
    farm: null,
    latestAction: id === 'cr-failed' ? { id: 'ma-decided-1', actionKind: 'NONE' } : null,
});

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({
        data: {
            notices: [
                notice('cr-captured', { capturedAt: '2026-12-20T08:00:01.000Z', captureError: null }),
                notice('cr-failed', { capturedAt: '2026-12-20T08:00:01.000Z', captureError: 'SUBJECT_NOT_FOUND' }),
                notice('cr-none', null),
            ],
        },
        error: undefined,
        isLoading: false,
        mutate: jest.fn(),
    }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    // The REAL shape: a builder function. A string here is what hid the
    // console's broken action URLs.
    useTenantApiUrl: () => (p: string) => `/api/t/platform${p}`,
}));
const apiGet = jest.fn();
const apiPost = jest.fn();
jest.mock('@/lib/api-client', () => ({
    parseApiError: async (res: Response) => ({ code: (await res.json()).error.code }),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: (...a: unknown[]) => apiPost(...a),
}));

import { ModerationQueueClient } from '@/app/t/[tenantSlug]/(app)/admin/moderation/ModerationQueueClient';

const E = (messages.moderationQueue as unknown as {
    evidence: { open: string; recordedNote: string; hide: string; failure: Record<string, string> };
}).evidence;

function renderQueue() {
    return render(
        <NextIntlClientProvider locale="en" messages={messages}>
            <ModerationQueueClient tenantSlug="platform" />
        </NextIntlClientProvider>,
    );
}

beforeEach(() => { apiGet.mockReset(); apiPost.mockReset(); });

describe('opening a notice’s saved copy', () => {
    it('is offered only where a copy was captured, and fetches nothing until asked', () => {
        renderQueue();
        const buttons = screen.getAllByRole('button', { name: E.open });
        expect(buttons).toHaveLength(1);
        expect(buttons[0]).toHaveAttribute('id', 'evidence-open-cr-captured');
        // The moderator is told before pressing that the opening is recorded.
        expect(screen.getByText(E.recordedNote)).toBeInTheDocument();
        expect(apiGet).not.toHaveBeenCalled();
        // A notice whose capture failed shows WHY, for the runbook's note.
        expect(screen.getByText(/SUBJECT_NOT_FOUND/)).toBeInTheDocument();
    });

    it('shows the copy on request, from the session door, and hides it again', async () => {
        apiGet.mockResolvedValue({
            state: 'captured', noticeId: 'cr-captured', subjectKind: 'DIRECT_MESSAGE',
            subjectId: 'dm-cr-captured', capturedAt: '2026-12-20T08:00:01.000Z',
            captureError: null, body: 'the reported words\nsecond line', accountIds: [],
        });
        renderQueue();
        fireEvent.click(screen.getByRole('button', { name: E.open }));

        await waitFor(() => expect(screen.getByText(/the reported words/)).toBeInTheDocument());
        expect(apiGet).toHaveBeenCalledWith(
            '/api/t/platform/admin/moderation/notices/cr-captured/snapshot');

        // Focus moves to the copy it opened…
        await waitFor(() =>
            expect(document.activeElement?.id).toBe('evidence-copy-cr-captured'));

        fireEvent.click(screen.getByRole('button', { name: E.hide }));
        expect(screen.queryByText(/the reported words/)).toBeNull();
        // …and back to the button that opened it, not to <body>.
        const reopen = screen.getByRole('button', { name: E.open });
        await waitFor(() => expect(document.activeElement).toBe(reopen));
    });

    it('says the copy was NOT shown when the opening could not be recorded', async () => {
        apiGet.mockRejectedValue(Object.assign(new Error('x'), { code: 'MODERATION_EVIDENCE_UNRECORDED' }));
        renderQueue();
        fireEvent.click(screen.getByRole('button', { name: E.open }));

        await waitFor(() => expect(screen.getByText(E.failure.UNRECORDED)).toBeInTheDocument());
        // Still closed, and still offered for a retry.
        expect(screen.queryByRole('button', { name: E.hide })).toBeNull();
        const retry = screen.getByRole('button', { name: E.open });
        expect(within(retry.parentElement as HTMLElement).getByText(E.failure.UNRECORDED)).toBeInTheDocument();
    });
});

describe('the account behind the reported item (#3850)', () => {
    const M = messages.moderationQueue as unknown as {
        accountLabel: string; rationaleLabel: string; record: string; decide: string;
        kind: Record<string, string>; evidence: { useAccount: string };
    };
    beforeEach(() => {
        apiGet.mockResolvedValue({
            state: 'captured', noticeId: 'cr-captured', subjectKind: 'LISTING', subjectId: 'l-1',
            capturedAt: '2026-12-20T08:00:01.000Z', captureError: null, body: 'words',
            accountIds: ['user-seller-1'],
        });
    });

    it('fills the account field, keeps what was typed, and chooses no outcome', async () => {
        renderQueue();
        fireEvent.click(screen.getAllByRole('button', { name: M.decide })[0]);
        const why = () => screen.getByRole('textbox', { name: new RegExp(M.rationaleLabel) });
        fireEvent.change(why(), { target: { value: 'fake ads' } });

        fireEvent.click(screen.getByRole('button', { name: E.open }));
        fireEvent.click(await screen.findByRole('button', { name: M.evidence.useAccount }));

        // Still «премахване на съдържание»: the click is not a decision.
        expect(screen.getByRole('radio', { name: new RegExp(M.kind.CONTENT_REMOVED) })).toBeChecked();
        expect(screen.getByRole('status')).toHaveTextContent('user-seller-1');
        expect(why()).toHaveValue('fake ads');
        expect(apiPost).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('radio', { name: new RegExp(M.kind.ACCOUNT_SUSPENDED) }));
        expect(screen.getByRole('textbox', { name: new RegExp(M.accountLabel) })).toHaveValue('user-seller-1');
        apiPost.mockResolvedValueOnce({ actionId: 'ma-1', status: 'ACTIONED' });
        fireEvent.click(screen.getByRole('button', { name: M.record }));
        await waitFor(() => expect(apiPost).toHaveBeenCalledWith(
            expect.any(String), expect.objectContaining({ suspendUserId: 'user-seller-1' })));
    });

    it('opens the decision when none is open', async () => {
        renderQueue();
        fireEvent.click(screen.getByRole('button', { name: E.open }));
        fireEvent.click(await screen.findByRole('button', { name: M.evidence.useAccount }));
        expect(screen.getByRole('status')).toHaveTextContent('user-seller-1');
    });
});

const QQ = messages.moderationQueue as unknown as {
    decide: string; record: string; rationaleLabel: string; copyActionId: string;
    outcome: Record<string, string>;
};

describe('the action id the restore and statement forms ask for', () => {
    it('is shown, with a copy button, on a decided notice', () => {
        renderQueue();
        expect(screen.getByText('Action id: ma-decided-1')).toBeInTheDocument();
        expect(screen.getAllByRole('button', { name: QQ.copyActionId })).toHaveLength(1);
    });

    it('is shown after a decision, from the POST’s answer', async () => {
        apiPost.mockResolvedValueOnce({ actionId: 'ma-just-now', status: 'REJECTED' });
        renderQueue();
        fireEvent.click(screen.getAllByRole('button', { name: QQ.decide })[0]);
        fireEvent.change(screen.getByRole('textbox', { name: new RegExp(QQ.rationaleLabel) }), {
            target: { value: 'nothing to act on' },
        });
        fireEvent.click(screen.getByRole('button', { name: QQ.record }));
        expect(await screen.findByText(QQ.outcome.ACTED)).toBeInTheDocument();
        expect(screen.getByText('Action id: ma-just-now')).toBeInTheDocument();
        expect(screen.getAllByRole('button', { name: QQ.copyActionId })).toHaveLength(2);
    });
});

describe('the item’s photo or voice note (#3758)', () => {
    const M = (messages.moderationQueue as unknown as {
        evidence: { open: string; hide: string; media: Record<string, string>; failure: Record<string, string> };
    }).evidence;
    const URL_ = '/api/t/platform/admin/moderation/notices/cr-captured/snapshot/media';
    const fetchMock = jest.fn();
    const realFetch = global.fetch;
    const realUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };

    const openCopy = async (media: unknown) => {
        apiGet.mockResolvedValue({
            state: 'captured', noticeId: 'cr-captured', subjectKind: 'CHANNEL_POST', subjectId: 'cp-1',
            capturedAt: '2026-12-20T08:00:01.000Z', captureError: null, body: 'words', accountIds: [], media,
        });
        const view = renderQueue();
        fireEvent.click(screen.getByRole('button', { name: M.open }));
        await screen.findByText('words');
        return view;
    };
    const file = (type: string) => ({ ok: true, blob: async () => new Blob(['x'], { type }) });
    const refusal = (code: string) => ({ ok: false, json: async () => ({ error: { code } }) });

    beforeEach(() => {
        fetchMock.mockReset();
        global.fetch = fetchMock as never;
        URL.createObjectURL = jest.fn(() => 'blob:recording');
        URL.revokeObjectURL = jest.fn();
    });
    afterEach(() => {
        global.fetch = realFetch;
        URL.createObjectURL = realUrl.create;
        URL.revokeObjectURL = realUrl.revoke;
    });

    it('fetches the photo on its own press, once, and shows it as a data: picture', async () => {
        await openCopy({ kind: 'photo', durationMs: null, captureError: null });
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockResolvedValue(file('image/jpeg'));
        fireEvent.click(screen.getByRole('button', { name: M.media.openPhoto }));

        const img = await screen.findByRole('img', { name: M.media.photoAlt });
        expect(img.getAttribute('src')).toMatch(/^data:image\/jpeg/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![0]).toBe(URL_);
        expect(document.activeElement).toContainElement(img);
        fireEvent.click(screen.getByRole('button', { name: M.hide }));
        expect(screen.queryByRole('img', { name: M.media.photoAlt })).toBeNull();
    });

    it('plays the recording from what it fetched, and lets go of it', async () => {
        const { unmount } = await openCopy({ kind: 'voice', durationMs: 7000, captureError: null });
        expect(screen.getByText(M.media.voice.replace('{seconds}', '7'))).toBeInTheDocument();
        fetchMock.mockResolvedValue(file('audio/mp4'));
        fireEvent.click(screen.getByRole('button', { name: M.media.openVoice }));

        // Never the route itself: a player asks for pieces, and each is an opening.
        expect(await screen.findByLabelText(M.media.voiceLabel)).toHaveAttribute('src', 'blob:recording');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        unmount();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:recording');
    });

    it('says why when it was not saved, and offers nothing to open', async () => {
        await openCopy({ kind: 'photo', durationMs: null, captureError: 'MEDIA_COPY_FAILED' });
        expect(screen.getByText(/MEDIA_COPY_FAILED/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: M.media.openPhoto })).toBeNull();
    });

    it.each([
        ['MODERATION_EVIDENCE_UNRECORDED', 'UNRECORDED'],
        ['MODERATION_EVIDENCE_MEDIA_NOT_FOUND', 'MISSING'],
        ['SOMETHING_ELSE', 'FAILED'],
    ])('a refusal with %s is said in words, and can be tried again', async (code, key) => {
        await openCopy({ kind: 'photo', durationMs: null, captureError: null });
        fetchMock.mockResolvedValue(refusal(code));
        fireEvent.click(screen.getByRole('button', { name: M.media.openPhoto }));
        expect(await screen.findByText(M.failure[key]!)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole('button', { name: M.media.openPhoto })).toBeEnabled());
    });

    it('offers nothing when the item had no attachment', async () => {
        await openCopy(null);
        expect(screen.queryByRole('button', { name: M.media.openPhoto })).toBeNull();
        expect(screen.queryByRole('button', { name: M.media.openVoice })).toBeNull();
    });
});
