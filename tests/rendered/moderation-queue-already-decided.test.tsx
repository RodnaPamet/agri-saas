/**
 * @jest-environment jsdom
 *
 * The moderation console's answer to `NOTICE_ALREADY_DECIDED` (409).
 *
 * `actOnNotice` now refuses a notice that is already ACTIONED or REJECTED — a
 * double submit, or two moderators on one notice, used to record a second
 * decision and queue a second Art 17 statement. The console must say what
 * happened (nothing was recorded) rather than the generic "try again", which
 * would invite exactly the repeat the refusal exists to stop; and it must
 * refresh, so the decided notice leaves the RECEIVED view.
 */
import * as React from 'react';
import { readCatalogue } from '../helpers/catalogue';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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

const mutate = jest.fn(async () => undefined);
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    // Key-aware: the queue gets a notice, the stats page's two reads get
    // nothing, which is enough to mount its statement form.
    useTenantSWR: (key: string) => !key.startsWith('/admin/moderation/notices')
        ? { data: undefined, error: undefined, isLoading: false, mutate }
        : ({
        data: {
            notices: [{
                id: 'cr-1',
                createdAt: '2026-12-20T08:00:00.000Z',
                subjectKind: 'LISTING',
                subjectId: 'el-1',
                reasonCode: 'MISLEADING_LISTING',
                status: 'RECEIVED',
                anonymous: true,
                detail: null,
                snapshot: null,
                subjectNoticeCount: 1,
            }],
        },
        error: undefined,
        isLoading: false,
        mutate,
    }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    // The REAL shape — a builder FUNCTION. This mock returned a string, which
    // is exactly what hid the console interpolating the function's source
    // into every action URL.
    useTenantApiUrl: () => (p: string) => `/api/t/platform${p}`,
}));
const apiPost = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
}));

import { ModerationQueueClient } from '@/app/t/[tenantSlug]/(app)/admin/moderation/ModerationQueueClient';
import { AccountActionsClient } from '@/app/t/[tenantSlug]/(app)/admin/moderation/AccountActionsClient';
import { HandlingStatsClient } from '@/app/t/[tenantSlug]/(app)/admin/moderation/HandlingStatsClient';
import {
    ActOnNoticeSchema,
    LiftSuspensionSchema,
    QueueStatementSchema,
    RestoreContentSchema,
    SuspendAccountSchema,
} from '@/lib/schemas';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';

const Q = messages.moderationQueue as unknown as {
    decide: string; record: string; rationaleLabel: string;
    outcome: Record<string, string>;
};

async function decideWith(rejection: unknown) {
    apiPost.mockRejectedValueOnce(rejection);
    render(
        <NextIntlClientProvider locale="en" messages={messages}>
            <ModerationQueueClient tenantSlug="platform" />
        </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: Q.decide }));
    fireEvent.change(screen.getByRole('textbox', { name: new RegExp(Q.rationaleLabel) }), {
        target: { value: 'misleading grade' },
    });
    fireEvent.click(screen.getByRole('button', { name: Q.record }));
}

describe('ModerationQueueClient — a notice already decided', () => {
    beforeEach(() => {
        mutate.mockClear();
        apiPost.mockReset();
    });

    it('says nothing was recorded, and refreshes the queue', async () => {
        await decideWith({ code: 'NOTICE_ALREADY_DECIDED', status: 409 });

        expect(await screen.findByText(Q.outcome.ALREADY_DECIDED)).toBeTruthy();
        expect(screen.queryByText(Q.outcome.FAILED)).toBeNull();
        await waitFor(() => expect(mutate).toHaveBeenCalled());
    });

    it('counts a reason that is being written as unsaved, until it is given up (#3903)', () => {
        withIntl(<ModerationQueueClient tenantSlug="platform" />);
        fireEvent.click(screen.getByRole('button', { name: Q.decide }));
        expect(hasUnsavedChanges()).toBe(false);
        fireEvent.change(screen.getByRole('textbox', { name: new RegExp(Q.rationaleLabel) }), {
            target: { value: 'misleading grade' },
        });
        expect(hasUnsavedChanges()).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: messages.moderationQueue.cancel }));
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('posts the decision to the session door’s real URL', async () => {
        await decideWith({ code: 'SOMETHING_ELSE', status: 500 });
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(apiPost.mock.calls[0][0]).toBe('/api/t/platform/admin/moderation/notices');
    });

    it('a different failure is still the generic one — the control', async () => {
        await decideWith({ code: 'SOMETHING_ELSE', status: 500 });

        expect(await screen.findByText(Q.outcome.FAILED)).toBeTruthy();
        expect(screen.queryByText(Q.outcome.ALREADY_DECIDED)).toBeNull();
    });
});

/**
 * All five console actions, end to end on the CLIENT side: the exact URL each
 * one requests, a payload the session route's own schema accepts, and what the
 * moderator sees when the server refuses with a reason the console has no arm
 * for. Nobody had pressed these buttons successfully — every URL carried the
 * builder function's source — so the URL alone was not enough to check.
 */
const AA = messages.moderationQueue as unknown as Record<string, Record<string, string>>;

function withIntl(ui: React.ReactElement) {
    return render(<NextIntlClientProvider locale="en" messages={messages}>{ui}</NextIntlClientProvider>);
}
/** By the field's whole label (a required marker may follow), so "Reason" is not "Reason for suspending". */
function type(label: string, value: string) {
    const exact = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\*?$`);
    fireEvent.change(screen.getByLabelText(exact), { target: { value } });
}
/** A refusal as the client throws it: coded, 4xx, with the server's localized sentence. */
const REFUSED = { code: 'MODERATION_SUBJECT_GONE', status: 400, message: 'That content is no longer there to remove.' };

describe('the console actions reach their routes with a body the route accepts', () => {
    beforeEach(() => { apiPost.mockReset(); apiDelete.mockReset(); mutate.mockClear(); });

    it('decide → /notices, and an unrecognised refusal shows the server’s reason', async () => {
        await decideWith(REFUSED);
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
        const [url, payload] = apiPost.mock.calls[0];
        expect(url).toBe('/api/t/platform/admin/moderation/notices');
        expect(ActOnNoticeSchema.safeParse(payload).success).toBe(true);
        expect(await screen.findByText(REFUSED.message)).toBeTruthy();
        expect(screen.queryByText(Q.outcome.FAILED)).toBeNull();
    });

    it('restore → /restore', async () => {
        apiPost.mockResolvedValueOnce({ restoreActionId: 'ma-2', restored: true });
        withIntl(<AccountActionsClient />);
        type(AA.restore.actionIdLabel, 'ma-1');
        type(AA.restore.reasonLabel, 'appeal upheld');
        fireEvent.click(screen.getByRole('button', { name: AA.restore.submit }));
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
        const [url, payload] = apiPost.mock.calls[0];
        expect(url).toBe('/api/t/platform/admin/moderation/restore');
        expect(RestoreContentSchema.safeParse(payload).success).toBe(true);
        expect(await screen.findByText(AA.restore.done)).toBeTruthy();
    });

    it('restore refused for a reason the console has no arm for → that reason', async () => {
        apiPost.mockRejectedValueOnce({ ...REFUSED, code: 'MODERATION_ACTION_NOT_REVERSIBLE', message: 'Only a content removal can be restored.' });
        withIntl(<AccountActionsClient />);
        type(AA.restore.actionIdLabel, 'ma-1');
        type(AA.restore.reasonLabel, 'appeal');
        fireEvent.click(screen.getByRole('button', { name: AA.restore.submit }));
        expect(await screen.findByText('Only a content removal can be restored.')).toBeTruthy();
        expect(screen.queryByText(AA.restore.failed)).toBeNull();
    });

    it('suspend → POST /suspensions', async () => {
        apiPost.mockResolvedValueOnce({ applied: true, alreadySuspended: false, sessionsRevoked: 1 });
        withIntl(<AccountActionsClient />);
        type(AA.suspend.userIdLabel, 'u-1');
        type(AA.suspend.reasonLabel, 'repeated scams');
        fireEvent.click(screen.getByRole('button', { name: AA.suspend.submit }));
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
        const [url, payload] = apiPost.mock.calls[0];
        expect(url).toBe('/api/t/platform/admin/moderation/suspensions');
        expect(SuspendAccountSchema.safeParse(payload).success).toBe(true);
        expect(await screen.findByText(AA.suspend.done)).toBeTruthy();
    });

    it('lift → DELETE /suspensions, with a JSON body the route accepts', async () => {
        apiDelete.mockResolvedValueOnce(undefined);
        withIntl(<AccountActionsClient />);
        type(AA.suspend.userIdLabel, 'u-1');
        fireEvent.click(screen.getByRole('button', { name: AA.lift.submit }));
        await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(1));
        const [url, init] = apiDelete.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('/api/t/platform/admin/moderation/suspensions');
        expect(new Headers(init.headers).get('content-type')).toBe('application/json');
        expect(LiftSuspensionSchema.safeParse(JSON.parse(String(init.body))).success).toBe(true);
        expect(await screen.findByText(AA.lift.done)).toBeTruthy();
    });

    it('queue a statement → /statements, and a refusal shows its reason', async () => {
        apiPost.mockRejectedValueOnce({ ...REFUSED, code: 'STATEMENT_ACTION_NOT_FOUND', message: 'That decision was not found.' });
        withIntl(<HandlingStatsClient />);
        type(AA.statements.actionIdLabel, 'ma-1');
        type(AA.statements.recipientLabel, 'u-1');
        type(AA.statements.bodyLabel, 'We removed your listing because…');
        fireEvent.click(screen.getByRole('button', { name: AA.statements.queueSubmit }));
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
        const [url, payload] = apiPost.mock.calls[0];
        expect(url).toBe('/api/t/platform/admin/moderation/statements');
        expect(QueueStatementSchema.safeParse(payload).success).toBe(true);
        expect(await screen.findByText('That decision was not found.')).toBeTruthy();
    });

    it('a failure with no reason is still the generic copy — control', async () => {
        apiPost.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        withIntl(<HandlingStatsClient />);
        type(AA.statements.actionIdLabel, 'ma-1');
        type(AA.statements.recipientLabel, 'u-1');
        type(AA.statements.bodyLabel, 'text');
        fireEvent.click(screen.getByRole('button', { name: AA.statements.queueSubmit }));
        expect(await screen.findByText(AA.statements.queueFailed)).toBeTruthy();
    });
});
