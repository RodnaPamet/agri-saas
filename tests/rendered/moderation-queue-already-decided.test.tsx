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
    useTenantSWR: () => ({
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
jest.mock('@/lib/api-client', () => ({
    apiPost: (...a: unknown[]) => apiPost(...a),
}));

import { ModerationQueueClient } from '@/app/t/[tenantSlug]/(app)/admin/moderation/ModerationQueueClient';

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
